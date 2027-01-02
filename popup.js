import { THEME_PRESETS, buildCustomTheme, resolveAnchors, getThemePreset, themeDisplayName, CUSTOM_THEME_PREFIX, badgeTextColorOn, customThemeDataAttr, randomThemeColors, auditThemeColors, themeColorsFromSeed } from './themes.js';

// 用户自定义主题：{ "custom:xxx": { label, anchors, dot, vars, bgGradient, ... } }
// 声明在模块顶部，避免早于主题系统初始化的调用（如 updateBadge）触发 TDZ 报错
let customThemes = {};

// ==================== 全局工具函数 ====================

// 注意：Chrome Extension 使用 chrome.notifications API（由 manifest.json 声明）
// 不需要使用 Web Notification API (window.Notification)
let toastTimer = null;
function hideToast() {
  const toast = document.getElementById("toast");
  if (toast) toast.classList.remove("show");
  clearTimeout(toastTimer);
}
// 第二个参数可选：{ action: "撤销", onAction: fn, duration: 3000 }
function showToast(msg, opts) {
  const toast = document.getElementById("toast");
  if (!toast) return;
  toast.textContent = "";
  toast.classList.toggle("has-action", !!(opts && opts.action));
  const text = document.createElement("span");
  text.className = "toast-text";
  text.textContent = msg;
  toast.appendChild(text);
  if (opts && opts.action) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-action";
    btn.textContent = opts.action;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      hideToast();
      if (typeof opts.onAction === "function") opts.onAction();
    });
    toast.appendChild(btn);
  }
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), (opts && opts.duration) || 2000);
}

// ==================== Ctrl+Z 撤销（写前快照，内存栈）====================
// 记录类 + "编辑"类操作统一走这里：写入 storage 前把旧值压栈，
// Ctrl+Z 或 Toast 里的「撤销」都能回退最近一次（深度 20）。
// 纯偏好选择（主题切换 / 语言 / 角标内容 / 默认首页）刻意不入栈。
const UNDO_DEPTH = 20;
const undoStack = [];

// 用前后记录条数判断操作类型，给撤销提示选文案
function inferUndoOp(before, after) {
  const count = (v) => {
    if (!v) return 0;
    if (Array.isArray(v)) return v.length;
    return Object.keys(v).reduce((n, k) => n + (Array.isArray(v[k]) ? v[k].length : 1), 0);
  };
  const a = count(before), b = count(after);
  if (b > a) return "add";
  if (b < a) return "delete";
  return "edit";
}

// 撤销栈存 chrome.storage.session：popup 关闭/重开后仍可 Ctrl+Z，关浏览器即清
function saveUndoStack() {
  if (!chrome.storage || !chrome.storage.session) return;
  try { chrome.storage.session.set({ undoStackSnapshot: undoStack.slice(-UNDO_DEPTH) }); } catch (e) {}
}
function loadUndoStack() {
  if (!chrome.storage || !chrome.storage.session) return;
  chrome.storage.session.get(["undoStackSnapshot"], (data) => {
    const arr = data && data.undoStackSnapshot;
    if (!Array.isArray(arr)) return;
    undoStack.length = 0;
    arr.slice(-UNDO_DEPTH).forEach(item => undoStack.push(item));
  });
}

function pushUndo(key, before, after, op) {
  let snapshot = before;
  if (before && typeof before === "object") {
    try { snapshot = JSON.parse(JSON.stringify(before)); } catch (e) { snapshot = before; }
  }
  undoStack.push({ key, before: snapshot, op: op || inferUndoOp(before, after), ts: Date.now() });
  if (undoStack.length > UNDO_DEPTH) undoStack.shift();
  saveUndoStack();
}

// 通用写入：先读旧值入栈，再写（内存里已被改过的场景也能拿到真正的旧值）
function setWithUndo(key, value, cb) {
  chrome.storage.local.get([key], (cur) => {
    pushUndo(key, cur ? cur[key] : undefined, value);
    chrome.storage.local.set({ [key]: value }, () => {
      if (chrome.runtime.lastError) console.error("[undo] 保存失败", key, chrome.runtime.lastError.message);
      if (typeof cb === "function") cb();
    });
  });
}

// 给「已删除 / 已修改」这类 toast 挂一个撤销按钮（5 秒内可点）
function undoToastOpts() {
  return { action: t("undoLast"), onAction: undoLast, duration: 5000 };
}

function undoToastText(op) {
  if (op === "delete") return t("undoDelete");
  if (op === "edit") return t("undoEdit");
  return t("toastUndoSuccess");
}

// 撤销后原地刷新受影响页面（不切页）+ 角标
function refreshAfterUndo(key) {
  const run = (fn, arg) => {
    if (typeof fn !== "function") return;
    try { fn(arg); } catch (e) { console.warn("[undo] 刷新失败", key, e); }
  };
  if (key === "mealRecords") { run(updateMealRecords); run(renderEatCalendar); run(renderEatStats); }
  else if (key === "drinkRecords") { run(updateDrinkUI); run(updateDrinkStats); run(renderDrinkCalendar); run(updateDrinkCounterDisplay); }
  else if (key === "poopRecords") { run(renderPoopCalendar); run(updatePoopTodayStatus); run(updatePoopStats); }
  else if (key === "peeRecords") { run(renderPeeCalendar); run(updatePeeTodayStatus); run(updatePeeStats); }
  else if (key === "periodCycles") { run(renderPeriodCalendar); run(updatePeriodStats); run(updatePeriodToggleBtn); run(renderPeriodBarChart); run(renderPeriodCycleTable); }
  else if (key === "todoRecords") { run(renderTodoCalendar); run(renderTodoList); }
  else if (key === "customReminders") { run(loadReminders, () => run(renderReminderList)); }
  else if (key === "customMealTags") { run(loadCustomTags, () => run(renderMealTags)); }
  else if (key === "customThemes") { run(renderCustomOptions); run(updateCustomTriggerUI); }
  run(updateBadge);
}

let undoing = false; // 防连击：上一笔还在写 storage 时忽略新的 Ctrl+Z，避免乱序写回
function undoLast() {
  if (undoing) return;
  const item = undoStack.pop();
  saveUndoStack();
  if (!item) { showToast(t("undoNothing")); return; }
  undoing = true;
  // 编辑弹窗开着时先关掉：否则表单里是"改完的值"，再点保存会把撤销结果盖回去
  const em = document.getElementById("editModal");
  if (em && em.classList.contains("show")) {
    try { hideEditModal(); } catch (e) { console.warn("[undo] 关闭弹窗失败", e); }
  }
  const done = () => {
    undoing = false;
    refreshAfterUndo(item.key);
    try { chrome.runtime.sendMessage({ type: "REFRESH_REMINDERS" }).catch(() => {}); } catch (e) {}
    showToast(undoToastText(item.op), { action: t("undoLast"), onAction: undoLast, duration: 5000 });
  };
  if (item.before === undefined || item.before === null) {
    chrome.storage.local.remove([item.key, item.key + "Backup"], done);
  } else {
    chrome.storage.local.set({ [item.key]: item.before, [item.key + "Backup"]: item.before }, done);
  }
}

// Ctrl+Z / ⌘Z：输入框、下拉、可编辑区里让路给浏览器原生的文字撤销
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
  if (String(e.key).toLowerCase() !== "z") return;
  const el = e.target;
  if (el && typeof el.closest === "function" && el.closest("input, textarea, select, [contenteditable='true']")) return;
  e.preventDefault();
  undoLast();
});

// ==================== 通用自定义 tooltip（替代原生 title）====================
let customTooltipEl = null;
let customTooltipTimer = null;
function getCustomTooltip() {
  if (!customTooltipEl) customTooltipEl = document.getElementById("customTooltip");
  return customTooltipEl;
}
function showCustomTooltip(target, text) {
  if (!text) return;
  const tip = getCustomTooltip();
  if (!tip) return;
  clearTimeout(customTooltipTimer);
  tip.textContent = text;
  tip.classList.add("show");
  // 临时显示以获取尺寸
  tip.style.visibility = "hidden";
  const tipRect = tip.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  let left = rect.left + rect.width / 2 - tipRect.width / 2;
  let top = rect.top - tipRect.height - 8;
  // 顶部空间不足时才翻到下方，避免 tooltip 被窗口裁切
  if (top < 8 && rect.bottom + 8 + tipRect.height <= window.innerHeight) {
    top = rect.bottom + 8;
  }
  left = Math.max(8, Math.min(left, window.innerWidth - tipRect.width - 8));
  if (top < 8) top = 8;
  tip.style.left = left + "px";
  tip.style.top = top + "px";
  tip.style.visibility = "";
}
function hideCustomTooltip() {
  const tip = getCustomTooltip();
  if (!tip) return;
  customTooltipTimer = setTimeout(() => tip.classList.remove("show"), 120);
}
// 事件委托：悬浮带 data-tooltip 的元素时显示
document.addEventListener("mouseover", (e) => {
  const el = e.target.closest("[data-tooltip], [data-i18n-range]");
  if (el) {
    const raw = el.getAttribute("data-tooltip") || el.getAttribute("data-i18n-range");
    const text = (typeof t === "function") ? t(raw) : raw;
    showCustomTooltip(el, text);
  }
});
document.addEventListener("mouseout", (e) => {
  const el = e.target.closest("[data-tooltip], [data-i18n-range]");
  if (el) hideCustomTooltip();
});


// 内联确认弹窗（替代浏览器原生 confirm）
function showConfirm(message, onOk, onCancel, title) {
  const overlay = document.getElementById("inlineConfirm");
  const titleEl = document.getElementById("inlineConfirmTitle");
  const msgEl = document.getElementById("inlineConfirmMsg");
  const okBtn = document.getElementById("inlineConfirmOk");
  const cancelBtn = document.getElementById("inlineConfirmCancel");
  if (!overlay || !msgEl || !okBtn || !cancelBtn) {
    if (window.confirm(message)) { if (onOk) onOk(); } else { if (onCancel) onCancel(); }
    return;
  }
  const newOk = okBtn.cloneNode(true);
  const newCancel = cancelBtn.cloneNode(true);
  okBtn.parentNode.replaceChild(newOk, okBtn);
  cancelBtn.parentNode.replaceChild(newCancel, cancelBtn);
  titleEl.textContent = title ? title : (t("confirmTitle") || "确认操作");
  msgEl.textContent = message;
  overlay.classList.add("show");
  function close(result) {
    overlay.classList.remove("show");
    if (result && onOk) onOk();
    else if (!result && onCancel) onCancel();
  }
  newOk.addEventListener("click", () => close(true));
  newCancel.addEventListener("click", () => close(false));
  overlay.onclick = (e) => { if (e.target === overlay) close(false); };
}

function getToday() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

// 强制本地时区构造 Date 后取星期几（防御性包装）
// 即使用户设了 timezoneOffset 偏移，也走"基于本地 0 点"再调整
function safeGetDay(year, month, day) {
  return new Date(year, month, day).getDay();
}

// 应用用户配置的时区偏移（小时）到 chrome.storage
// 偏移单位：小时，正数=加时间（如 +8 = UTC+8 北京），负数=减时间（如 -5 = UTC-5 纽约）
// 不配置时使用浏览器系统时区
async function getTimezoneOffsetHours() {
  return new Promise(resolve => {
    chrome.storage.local.get(['timezoneOffsetHours'], r => {
      resolve(typeof r.timezoneOffsetHours === 'number' ? r.timezoneOffsetHours : null);
    });
  });
}

// 数据迁移：将旧的 fullness 值(1/2/3)迁移到新的值(1/2/3/4/5)
function migrateFullnessData() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["mealRecords"], (data) => {
      const records = data.mealRecords || {};
      let needsMigration = false;
      
      // 遍历所有日期的记录
      for (const dateStr in records) {
        records[dateStr].forEach(meal => {
          if (meal.fullness && meal.fullness >= 1 && meal.fullness <= 3) {
            // 旧数据：1=饿, 2=刚好, 3=撑
            // 新数据：1=很饿, 2=有点饿, 3=刚好, 4=有点撑, 5=很撑
            const oldValue = meal.fullness;
            const mapping = { 1: 2, 2: 3, 3: 4 }; // 旧值映射到新值（取中间偏左）
            meal.fullness = mapping[oldValue];
            needsMigration = true;
          }
        });
      }
      
      // 如果有需要迁移的数据，保存回 storage
      if (needsMigration) {
        persistRecords('mealRecords', records, () => {
          console.log("Fullness data migrated successfully");
          resolve();
        }, { skipUndo: true });
      } else {
        resolve();
      }
    });
  });
}

const CN_NUMS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
function toChineseNum(n) {
  if (n <= 10) return CN_NUMS[n];
  if (n < 20) return "十" + (n % 10 === 0 ? "" : CN_NUMS[n % 10]);
  return CN_NUMS[Math.floor(n / 10)] + "十" + (n % 10 === 0 ? "" : CN_NUMS[n % 10]);
}

function getWeekRange() {
  const now = new Date();
  const dayOfWeek = now.getDay();
  const monday = new Date(now);
  monday.setDate(now.getDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1));
  monday.setHours(0, 0, 0, 0);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  return { start: monday, end: sunday };
}

function getMonthRange() {
  const now = new Date();
  const firstDay = new Date(now.getFullYear(), now.getMonth(), 1);
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  return { start: firstDay, end: lastDay };
}

function formatDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function formatDateDisplay(dateStr) {
  const [y, m, d] = dateStr.split("-");
  return t("dateDisplay", { y, m: parseInt(m), d: parseInt(d) });
}

// ==================== 趋势 mini 图（trend chart）====================
// 构建「start → 今天」的每日计数；未来日期不参与绘制，避免出现 0 值假尾巴
function buildTrendData(records, start, end) {
  const items = [];
  const todayStr = getToday();
  const cur = new Date(start);
  const stop = new Date(end);
  while (cur <= stop) {
    const ds = formatDate(cur);
    items.push({ date: ds, count: (records[ds] || []).length });
    if (ds >= todayStr) break;
    cur.setDate(cur.getDate() + 1);
  }
  return items;
}

function roundRectPath(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function formatMonthDay(dateStr) {
  const parts = String(dateStr).split("-");
  if (parts.length < 3) return dateStr;
  return parseInt(parts[1], 10) + "/" + parseInt(parts[2], 10);
}

const TREND_FONT = '10px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';

// items: [{ date: "YYYY-MM-DD", count: Number }]
// opts:  { color, rangeLabel }
function renderTrend(canvasId, items, opts) {
  opts = opts || {};
  const canvas = document.getElementById(canvasId);
  if (!canvas || !canvas.getContext) return;
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(80, Math.round(rect.width) || 300);
  const cssH = Math.max(48, Math.round(rect.height) || 64);
  canvas.width = Math.floor(cssW * dpr);
  canvas.height = Math.floor(cssH * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const styles = getComputedStyle(document.body);
  const color = (opts.color
    || styles.getPropertyValue("--primary-text")
    || styles.getPropertyValue("--primary")).trim() || "#0b6bff";
  const muted = styles.getPropertyValue("--muted").trim() || "#9aa4b2";

  const data = Array.isArray(items) ? items : [];
  const total = data.reduce((a, b) => a + b.count, 0);

  // 空数据占位
  if (data.length === 0 || total === 0) {
    ctx.fillStyle = muted;
    ctx.font = TREND_FONT;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(t("trendNoData"), cssW / 2, cssH / 2 + 4);
    canvas._trendItems = null;
    canvas._trendGeom = null;
    return;
  }

  const padL = 2;
  const padR = 2;
  const padTop = 14;
  const padBottom = 12;
  const plotW = Math.max(10, cssW - padL - padR);
  const plotH = Math.max(10, cssH - padTop - padBottom);
  const max = Math.max(...data.map(d => d.count));
  const avg = total / data.length;
  const baseY = padTop + plotH;

  // 均值虚线（数据点太少时均值无意义，不画）
  const showAvg = data.length >= 3;
  const avgY = baseY - (avg / max) * plotH;
  if (showAvg) {
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = muted;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, avgY + 0.5);
    ctx.lineTo(padL + plotW, avgY + 0.5);
    ctx.stroke();
    ctx.restore();
  }

  // 柱子：今日实色，其余半透明；0 值画小圆点
  // 柱宽设上限并整体居中，避免数据点很少时（如月初）一根柱子撑满整行。
  // 柱间距按柱宽自适应（而不是固定 1px）：所有柱子都是同一个主色，间距太窄时
  // 相邻同色柱子会糊成一条色带（自定义主题下尤其明显），这里保证至少 2px、通常 3~4px。
  const n = data.length;
  // 间距随柱子数量收缩，但永远留出可见缝隙：一天/一周/半月 4px，整月 3px。
  // 取固定档位（而不是按柱宽迭代）是为了避免"间距↔柱宽"互相影响导致溢出画布。
  const gap = n <= 1 ? 0 : n > 26 ? 3 : 4;
  const barW = Math.min(18, Math.max(2, (plotW - (n - 1) * gap) / n));
  const groupW = n * barW + (n - 1) * gap;
  const offset = Math.max(0, (plotW - groupW) / 2);
  data.forEach((d, i) => {
    const x = padL + offset + i * (barW + gap);
    const isToday = i === n - 1;
    if (d.count === 0) {
      ctx.save();
      ctx.globalAlpha = 0.4;
      ctx.fillStyle = muted;
      ctx.beginPath();
      ctx.arc(x + barW / 2, baseY - 1.5, 1.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }
    const h = Math.max(2, (d.count / max) * plotH);
    ctx.save();
    // 不透明度随柱高递增（0.58 → 1）：柱子全是同一个主色，只有高度一个维度时
    // 相邻同色柱很容易糊成一片色带；加上深浅层次后既拉开了对比，也让高低更直观。
    // 下限不取太低，否则深色主题里最矮的柱子会和卡片底色糊在一起。
    ctx.globalAlpha = isToday ? 1 : 0.58 + 0.42 * (d.count / max);
    ctx.fillStyle = color;
    roundRectPath(ctx, x, baseY - h, barW, h, Math.min(3, barW / 2));
    ctx.fill();
    ctx.restore();
  });

  // 标注：左上范围、右上 均/峰、底部首尾日期
  ctx.font = TREND_FONT;
  ctx.fillStyle = muted;
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillText(opts.rangeLabel || "", padL, 1);
  ctx.textAlign = "right";
  const metaText = (showAvg ? t("trendAvg") + " " + avg.toFixed(1) + "  ·  " : "") + t("trendPeak") + " " + max;
  ctx.fillText(metaText, cssW - padR, 1);
  ctx.textBaseline = "bottom";
  ctx.textAlign = "left";
  ctx.fillText(formatMonthDay(data[0].date), padL, cssH);
  ctx.textAlign = "right";
  ctx.fillText(formatMonthDay(data[n - 1].date), cssW - padR, cssH);

  canvas._trendItems = data;
  canvas._trendGeom = { padL: padL, barW: barW, gap: gap, n: n, offset: offset };
}

function showTrendTooltip(clientX, clientY, text) {
  const tip = getCustomTooltip();
  if (!tip) return;
  clearTimeout(customTooltipTimer);
  tip.textContent = text;
  tip.classList.add("show");
  tip.style.visibility = "hidden";
  const rect = tip.getBoundingClientRect();
  let left = clientX - rect.width / 2;
  let top = clientY - rect.height - 10;
  left = Math.max(8, Math.min(left, window.innerWidth - rect.width - 8));
  if (top < 8) top = clientY + 14;
  tip.style.left = left + "px";
  tip.style.top = top + "px";
  tip.style.visibility = "";
}

function bindTrendTooltips() {
  document.querySelectorAll(".trend-canvas").forEach((canvas) => {
    canvas.addEventListener("mousemove", (e) => {
      const items = canvas._trendItems;
      const geom = canvas._trendGeom;
      if (!items || !geom) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      let idx = Math.floor((x - geom.padL - geom.offset) / (geom.barW + geom.gap));
      idx = Math.max(0, Math.min(items.length - 1, idx));
      const d = items[idx];
      showTrendTooltip(e.clientX, e.clientY, formatDateDisplay(d.date) + " · " + d.count + " " + t("times"));
    });
    canvas.addEventListener("mouseleave", hideCustomTooltip);
  });
}

bindTrendTooltips();

// 语言变化后用新语言重绘图表标注（只在语言真正变化时执行一次）
let _lastTrendLang = null;
document.addEventListener("i18nApplied", () => {
  if (_lastTrendLang === currentLang) return;
  _lastTrendLang = currentLang;
  updateDrinkStats();
});

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ==================== 公共存储操作 ====================
// 通用删除记录：从指定 key 的存储中删除某天某条记录
// callback(records, targetDate, isEmpty) 在存储写入完成后调用
function _deleteRecordFromStorage(key, targetDate, idx, callback) {
  chrome.storage.local.get([key], (data) => {
    const records = data[key] || {};
    if (!records[targetDate]) return callback(null);
    pushUndo(key, records, null, "delete"); // 在 splice 之前快照，Ctrl+Z 可恢复这条
    records[targetDate].splice(idx, 1);
    const isEmpty = records[targetDate].length === 0;
    if (isEmpty) delete records[targetDate];
    chrome.storage.local.set({ [key]: records }, () => {
      showToast(t("toastDeleteSuccess"), undoToastOpts());
      callback(records, targetDate, isEmpty);
    });
  });
}

// ==================== 页面切换 ====================
let currentTab = "eat";

let isFirstTabSwitch = true;
let isSwitching = false;

// 页面可见后重绘该页趋势图（隐藏页量到的宽度为 0，会导致图表缩放失真）
function refreshTabTrend(tab) {
  if (tab === "drink") updateDrinkStats();
}

function switchTab(tab, force = false) {
  if (!force && !isFirstTabSwitch && tab === currentTab) return;
  if (isSwitching) return; // 防止动画期间重复切换
  isSwitching = true;
  const oldTab = currentTab;
  currentTab = tab;

  // 导航高亮
    ["eat", "drink", "poop", "pee", "period", "todo"].forEach(tabName => {
      const navEl = document.getElementById(`nav${tabName.charAt(0).toUpperCase() + tabName.slice(1)}`);
      if (navEl) {
        navEl.classList.toggle("active", tabName === tab);
      }
    });

  const oldPage = document.getElementById(`page${oldTab.charAt(0).toUpperCase() + oldTab.slice(1)}`);
  const newPage = document.getElementById(`page${tab.charAt(0).toUpperCase() + tab.slice(1)}`);

  if (isFirstTabSwitch) {
    // 首次加载：无动画
    isFirstTabSwitch = false;
    oldPage.classList.remove("active");
    newPage.classList.add("active");
    isSwitching = false;
  } else {
    // 添加退出动画
    oldPage.style.transition = "opacity 0.15s ease, transform 0.15s ease";
    oldPage.style.opacity = "0";
    oldPage.style.transform = "translateX(-12px)";

    setTimeout(() => {
      oldPage.classList.remove("active");
      oldPage.style.opacity = "";
      oldPage.style.transform = "";
      oldPage.style.transition = "";

      // 显示新页面并添加进入动画
      newPage.classList.add("active");
      newPage.style.opacity = "0";
      newPage.style.transform = "translateX(12px)";
      newPage.style.transition = "none";

      requestAnimationFrame(() => {
        newPage.style.transition = "opacity 0.2s ease, transform 0.2s ease";
        newPage.style.opacity = "1";
        newPage.style.transform = "translateX(0)";
        // 页面真正可见后重绘趋势图，保证 canvas 量到真实宽度
        refreshTabTrend(tab);
        // 动画完成后重置标志
        setTimeout(() => { isSwitching = false; }, 200);
      });
    }, 140);
  }

  // 初始化对应页面
  if (tab === "eat") initEatPage();
  if (tab === "drink") { updateDrinkUI(); updateDrinkStats(); renderDrinkCalendar(); }
  if (tab === "poop") {
    renderBristolMainSelector();
    renderPoopAmountSelector();
    clearPoopAmount();
    renderPoopColorSelector();
    clearPoopColor();
    renderPoopCalendar();
    updatePoopTodayStatus();
    updatePoopStats();
  }
  if (tab === "pee") {
    renderPeeCalendar();
    updatePeeTodayStatus();
    updatePeeStats();
    renderPeeAmountSelector();
    clearPeeAmount();
    renderPeeColorSelector();
    clearPeeColor();
  }
  if (tab === "period") {
    updatePeriodToggleBtn();
    renderPeriodCalendar();
    updatePeriodStats();
    renderPeriodBarChart();
    renderPeriodCycleTable();
    initPeriodMoodBtns();
    initPeriodSymptomBtns();
    initPeriodBloodColorBtns();
  }
  if (tab === "todo") {
    renderTodoCalendar();
    renderTodoList();
  }
}

// ==================== 吃 - 饮食记录 ====================
const mealInput = document.getElementById("mealInput");
const mealTypeSelect = document.getElementById("mealType");
const addMealBtn = document.getElementById("addMealBtn");
const mealRecordsList = document.getElementById("mealRecordsList");
const mealCount = document.getElementById("mealCount");
const mealRating = document.getElementById("mealRating");
const mealRatingText = document.getElementById("mealRatingText");
const mealTimeInput = document.getElementById("mealTimeInput");
const applyMealTimeBtn = document.getElementById("applyMealTimeBtn");

// 饮食默认时间（早餐/午餐/晚餐/加餐）
let mealDefaultTimes = { breakfast: "07:30", lunch: "12:00", dinner: "18:30", snack: "15:00" };

function loadMealDefaultTimes(callback) {
  chrome.storage.local.get(["mealDefaultTimes"], (data) => {
    if (data.mealDefaultTimes) {
      mealDefaultTimes = { ...mealDefaultTimes, ...data.mealDefaultTimes };
    } else {
      // 首次使用，保存默认值
      chrome.storage.local.set({ mealDefaultTimes });
    }
    if (callback) callback();
  });
}

// 根据当前餐次应用默认时间到时间输入框
function applyMealDefaultTimeToInput(type) {
  if (!mealTimeInput) return;
  const mealType = type || (mealTypeSelect ? mealTypeSelect.value : "breakfast");
  mealTimeInput.value = mealDefaultTimes[mealType] || "12:00";
}

// 餐次切换时自动应用默认时间
if (mealTypeSelect) {
  mealTypeSelect.addEventListener("change", (e) => {
    applyMealDefaultTimeToInput(e.target.value);
  });
}

// 打开默认时间设置弹窗
function openMealDefaultSettingsModal() {
  const modal = document.getElementById("mealDefaultTimeModal");
  if (!modal) return;
  
  // 填充当前默认值
  const ids = { breakfast: "modalDefaultTimeBreakfast", lunch: "modalDefaultTimeLunch", dinner: "modalDefaultTimeDinner", snack: "modalDefaultTimeSnack" };
  Object.entries(ids).forEach(([key, id]) => {
    const el = document.getElementById(id);
    if (el) el.value = mealDefaultTimes[key] || "12:00";
  });
  
  modal.classList.add("active");
  requestAnimationFrame(() => { if (window.updateCustomScrollbar) window.updateCustomScrollbar(); });
}

// 关闭默认时间设置弹窗
function closeMealDefaultSettingsModal() {
  const modal = document.getElementById("mealDefaultTimeModal");
  if (modal) modal.classList.remove("active");
  if (window.updateCustomScrollbar) window.updateCustomScrollbar();
}

// 保存默认时间设置
function saveMealDefaultSettings() {
  const ids = { breakfast: "modalDefaultTimeBreakfast", lunch: "modalDefaultTimeLunch", dinner: "modalDefaultTimeDinner", snack: "modalDefaultTimeSnack" };
  Object.entries(ids).forEach(([key, id]) => {
    const el = document.getElementById(id);
    if (el) mealDefaultTimes[key] = el.value;
  });
  chrome.storage.local.set({ mealDefaultTimes });
  
  // 如果当前时间输入框显示的是某个餐次的默认时间，则更新它
  applyMealDefaultTimeToInput();
  
  closeMealDefaultSettingsModal();
  showToast(t("toastSettingsSaved") || "设置已保存");
}

// 初始化：绑定设置按钮事件
const openMealDefaultSettingsBtn = document.getElementById("openMealDefaultSettings");
if (openMealDefaultSettingsBtn) {
  openMealDefaultSettingsBtn.addEventListener("click", openMealDefaultSettingsModal);
}

let currentMealRating = 0; // 当前选中的评分

// 饱腹感选择器
const fullnessBtns = document.getElementById("fullnessBtns");
let selectedFullness = 0; // 0=未选, 1=饿, 2=刚好, 3=撑

// 饮食快速标签
const mealTagsRow = document.getElementById("mealTagsRow");
const mealTagsWrap = document.getElementById("mealTagsWrap");
const mealTagsHeader = document.getElementById("mealTagsHeader");
const mealTagsToggle = document.getElementById("mealTagsToggle");
let selectedMealTags = [];
let customMealTags = []; // {name, emoji}
let selectedTagEmoji = "";
let isMealTagsCollapsed = false;

// 饮食统计模式
let eatStatsMode = "week";

// 渲染饱腹感选择器
function renderFullnessSelector() {
  const levels = t("fullnessLevels") || [];
  if (!fullnessBtns) return;
  fullnessBtns.innerHTML = levels.map((label, i) =>
    `<button class="fullness-btn" data-level="${i+1}">${label}</button>`
  ).join("");

  fullnessBtns.querySelectorAll(".fullness-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const level = parseInt(btn.dataset.level);
      if (selectedFullness === level) {
        selectedFullness = 0;
        btn.classList.remove("active");
      } else {
        selectedFullness = level;
        fullnessBtns.querySelectorAll(".fullness-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
      }
    });
  });
}

// 渲染饮食快速标签
function renderMealTags() {
  const tags = t("mealTags") || [];
  const emojis = t("mealTagEmojis") || [];
  if (!mealTagsRow) return;

  // 记住折叠状态，渲染后恢复
  const wasCollapsed = isMealTagsCollapsed;

  let html = tags.map((tag, i) =>
    `<button class="meal-tag-btn ${selectedMealTags.includes(tag) ? 'active' : ''}" data-tag="${tag}" data-idx="${i}">${emojis[i] || ''} ${tag}</button>`
  ).join("");

  // 自定义标签
  customMealTags.forEach((ct, i) => {
    html += `<button class="meal-tag-btn ${selectedMealTags.includes(ct.name) ? 'active' : ''}" data-tag="${ct.name}" data-custom-idx="${i}">${ct.emoji} ${ct.name}<span class="meal-tag-del" data-del-idx="${i}">&times;</span></button>`;
  });

  // + 自定义按钮
  html += `<button class="meal-tag-add-btn" id="addCustomTagBtn">${t('customTag') || '\u81EA\u5B9A\u4E49'}</button>`;

  mealTagsRow.innerHTML = html;

  // 恢复折叠状态
  if (wasCollapsed) mealTagsRow.style.display = "none";

  // 预设标签点击
  mealTagsRow.querySelectorAll(".meal-tag-btn:not([data-custom-idx])").forEach(btn => {
    btn.addEventListener("click", () => {
      const tag = btn.dataset.tag;
      const idx = selectedMealTags.indexOf(tag);
      if (idx >= 0) {
        selectedMealTags.splice(idx, 1);
        btn.classList.remove("active");
      } else {
        selectedMealTags.push(tag);
        btn.classList.add("active");
      }
    });
  });

  // 自定义标签点击
  mealTagsRow.querySelectorAll(".meal-tag-btn[data-custom-idx]").forEach(btn => {
    btn.addEventListener("click", (e) => {
      if (e.target.classList.contains("meal-tag-del")) return;
      const tag = btn.dataset.tag;
      const idx = selectedMealTags.indexOf(tag);
      if (idx >= 0) {
        selectedMealTags.splice(idx, 1);
        btn.classList.remove("active");
      } else {
        selectedMealTags.push(tag);
        btn.classList.add("active");
      }
    });
  });

  // 删除自定义标签
  mealTagsRow.querySelectorAll(".meal-tag-del").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const idx = parseInt(btn.dataset.delIdx);
      const removedName = customMealTags[idx]?.name;
      customMealTags.splice(idx, 1);
      // 同时从已选中移除
      const si = selectedMealTags.indexOf(removedName);
      if (si >= 0) selectedMealTags.splice(si, 1);
      saveCustomTags();
      renderMealTags();
    });
  });

  // + 按钮
  const addBtn = document.getElementById("addCustomTagBtn");
  if (addBtn) {
    addBtn.addEventListener("click", openTagModal);
  }

  // 同步折叠状态
  if (mealTagsToggle) {
    mealTagsToggle.textContent = isMealTagsCollapsed ? "▶" : "▼";
  }
  if (isMealTagsCollapsed && mealTagsRow) {
    mealTagsRow.style.display = "none";
  }
}

function clearMealTags() {
  selectedMealTags = [];
  mealTagsRow?.querySelectorAll(".meal-tag-btn").forEach(b => b.classList.remove("active"));
}

// 备注关键词自动识别标签
function autoDetectTags(remark) {
  if (!remark) return [];
  const kwMap = {
    "中式": ["米饭", "面条", "馒头", "炒菜", "中餐", "家常"],
    "西式": ["汉堡", "披萨", "牛排", "意面", "沙拉", "三明治"],
    "日式": ["寿司", "拉面", "刺身", "日料", "天妇罗"],
    "韩式": ["韩", "泡菜", "石锅", "拌饭", "烤肉", "部队锅"],
    "泰式": ["泰", "冬阴功", "咖喱", "芒果糯米饭"],
    "东南亚": ["东南亚", "越南", "印尼", "马来西亚", "新加坡", "咖喱"],
    "清淡": ["粥", "清汤", "蒸", "煮", "清淡"],
    "油腻": ["炸", "煎", "红烧", "油腻", "火锅"],
    "素食": ["素", "蔬菜", "豆腐", "斋"],
    "海鲜": ["鱼", "虾", "蟹", "贝", "海鲜", "刺身"],
    "烧烤": ["烧烤", "烤串", "烤肉", "BBQ", "bbq"],
    "外卖": ["外卖", "美团", "饿了么", "配送"],
    "自炊": ["自己做的", "在家做", "自制"],
    "路边摊": ["路边摊", "小摊", "摆摊", "夜市"],
    "夜宵": ["夜宵", "宵夜", "深夜"],
    "零食": ["零食", "薯片", "饼干", "坚果", "巧克力"]
  };
  const autoTags = [];
  const lowerRemark = remark.toLowerCase();
  Object.keys(kwMap).forEach(tag => {
    if (kwMap[tag].some(kw => lowerRemark.includes(kw))) {
      autoTags.push(tag);
    }
  });
  // 自定义标签：用名称本身做关键词匹配
  customMealTags.forEach(ct => {
    if (lowerRemark.includes(ct.name.toLowerCase())) {
      autoTags.push(ct.name);
    }
  });
  return autoTags;
}

// 初始化饮食页面
/**
 * 根据当前时间判断餐次
 * 早餐 04:00-10:00、午餐 10:00-15:00、晚餐 15:00-21:00、加餐 21:00-04:00
 */
function getCurrentMealTypeByTime() {
  const hour = new Date().getHours();
  if (hour >= 4 && hour < 10) return "breakfast";
  if (hour >= 10 && hour < 15) return "lunch";
  if (hour >= 15 && hour < 21) return "dinner";
  return "snack";
}

async function initEatPage() {
  // 先迁移旧数据，等待完成后再渲染
  await migrateFullnessData();

  // 加载饮食默认时间
  await new Promise(resolve => loadMealDefaultTimes(resolve));

  renderFullnessSelector();
  loadCustomTags(() => {
    renderMealTags();
  });
  // 快捷标签折叠/展开 — JS 直接控制 display，不依赖 CSS 类
  function toggleMealTagsCollapse() {
    isMealTagsCollapsed = !isMealTagsCollapsed;
    if (mealTagsRow) mealTagsRow.style.display = isMealTagsCollapsed ? "none" : "";
    if (mealTagsToggle) mealTagsToggle.textContent = isMealTagsCollapsed ? "▶" : "▼";
  }

  if (mealTagsToggle) {
    mealTagsToggle.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleMealTagsCollapse();
    });
  }

  // 点击标题文字也能折叠
  if (mealTagsHeader) {
    mealTagsHeader.addEventListener("click", (e) => {
      if (e.target === mealTagsHeader || e.target.closest('span[data-i18n="mealTagsLabel"]')) {
        e.preventDefault();
        toggleMealTagsCollapse();
      }
    });
  }

  // 根据当前时间自动识别餐次
  const autoMealType = getCurrentMealTypeByTime();
  if (mealTypeSelect) {
    mealTypeSelect.value = autoMealType;
  }

  // 初始化时间输入框为当前餐次的默认时间
  applyMealDefaultTimeToInput();

  renderEatCalendar();
  updateMealRecords();
  renderEatStats();
}

// 自定义标签弹窗
function openTagModal() {
  const modal = document.getElementById("tagModal");
  const emojiGrid = document.getElementById("emojiGrid");
  const nameInput = document.getElementById("tagNameInput");
  if (!modal || !emojiGrid) return;

  const emojis = ["🍜","🍲","🥗","🍕","🥪","🌮","🌯","🍛","🍝","🍣","🍤","🍗","🍖","🥩","🥓","🍳","🧀","🥖","🥨","🍞","🥐","🥯","🧇","🥞","🍩","🍪","🍫","🍬","🍭","🍮","🍰","🧁","🥧","🍦","🍨","🍧","🍡","🍢","🥟","🥠","🥡","🍱","🍘","🍙","🍚","🍠","🥮","🎂","🍿","🌰","🥜","🍯","🥛","☕","🍵","🧃","🥤","🍶","🍺","🍻","🥂","🍷","🥃","🍸","🍹","🧉","🍾"];

  selectedTagEmoji = "";
  if (nameInput) nameInput.value = "";

  emojiGrid.innerHTML = emojis.map(e =>
    `<button class="emoji-btn" data-emoji="${e}">${e}</button>`
  ).join("");

  emojiGrid.querySelectorAll(".emoji-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      emojiGrid.querySelectorAll(".emoji-btn").forEach(b => b.classList.remove("selected"));
      btn.classList.add("selected");
      selectedTagEmoji = btn.dataset.emoji;
    });
  });

  modal.classList.add("active");
}

function closeTagModal() {
  const modal = document.getElementById("tagModal");
  if (modal) modal.classList.remove("active");
  selectedTagEmoji = "";
}

function confirmAddCustomTag() {
  const nameInput = document.getElementById("tagNameInput");
  const name = nameInput ? nameInput.value.trim() : "";

  if (!name) {
    showToast(t("tagNameRequired") || "请输入标签名称");
    return;
  }
  if (!selectedTagEmoji) {
    showToast(t("emojiRequired") || "请选择一个 emoji");
    return;
  }
  if (name.length > 6) {
    showToast(t("tagNameTooLong") || "标签名称最多6个字");
    return;
  }

  const allPresetTags = t("mealTags") || [];
  if (allPresetTags.includes(name)) {
    showToast(t("tagExists") || "标签已存在");
    return;
  }
  if (customMealTags.some(tag => tag.name === name)) {
    showToast(t("tagExists") || "标签已存在");
    return;
  }

  customMealTags.push({ name, emoji: selectedTagEmoji });
  saveCustomTags();
  renderMealTags();
  closeTagModal();
  showToast(t("tagAdded") || "标签已添加");
}

function loadCustomTags(cb) {
  chrome.storage.local.get(["customMealTags"], (data) => {
    customMealTags = data.customMealTags || [];
    if (cb) cb();
  });
}

function saveCustomTags() {
  setWithUndo("customMealTags", customMealTags);
}

// 评价文本映射（支持半星：0.5~5，共10档）
function getRatingTextMap() {
  const texts = t("ratingTexts") || [];
  return {
    0: t("ratingNone"),
    0.5: "😞 " + (texts[0] || ""),
    1: "😞 " + (texts[1] || ""),
    1.5: "😐 " + (texts[2] || ""),
    2: "😐 " + (texts[3] || ""),
    2.5: "😊 " + (texts[4] || ""),
    3: "😊 " + (texts[5] || ""),
    3.5: "😄 " + (texts[6] || ""),
    4: "😄 " + (texts[7] || ""),
    4.5: "🤩 " + (texts[8] || ""),
    5: "🤩 " + (texts[9] || "")
  };
}

// 根据评分值计算评价文本
function getRatingText(rating) {
  if (!rating || rating === 0) return t("ratingNone");
  return getRatingTextMap()[rating] || t("ratingNone");
}

// 生成5颗星的显示HTML（支持半星）
function getRatingStarsHtml(rating) {
  if (!rating || rating === 0) return "";
  const starSvg = '<svg viewBox="0 0 24 24" width="12" height="12" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
  let html = '<span class="rating-stars-display" style="display:inline-flex;align-items:center;gap:2px;">';
  for (let i = 1; i <= 5; i++) {
    if (i <= Math.floor(rating)) {
      html += '<span style="color:#F59E0B;line-height:0;">' + starSvg + '</span>';
    } else if (i - 0.5 === rating) {
      html += '<span style="position:relative;display:inline-flex;align-items:center;justify-content:center;width:12px;height:12px;color:#e0e0e0;line-height:0;">' + starSvg + '<span style="position:absolute;top:0;left:0;color:#F59E0B;line-height:0;overflow:hidden;width:50%;height:100%;display:flex;align-items:center;">' + starSvg + '</span></span>';
    } else {
      html += '<span style="color:#e0e0e0;line-height:0;">' + starSvg + '</span>';
    }
  }
  html += '</span>';
  return html;
}

// 星级评分事件处理（5颗星，支持半星）
if (mealRating) {
  const stars = mealRating.querySelectorAll(".star");

  // 更新星星显示（实际选中状态）
  function updateStarsDisplay(rating) {
    stars.forEach((star, idx) => {
      const starValue = idx + 1;
      const fill = star.querySelector(".fill");

      if (rating === 0) {
        fill.style.clipPath = "inset(0 100% 0 0)";
      } else if (starValue <= Math.floor(rating)) {
        fill.style.clipPath = "inset(0 0% 0 0)";
      } else if (starValue - 0.5 === rating) {
        fill.style.clipPath = "inset(0 50% 0 0)";
      } else {
        fill.style.clipPath = "inset(0 100% 0 0)";
      }
    });
  }

  stars.forEach((star, idx) => {
    // 鼠标移动时判断是左半边还是右半边，实时预览
    star.addEventListener("mousemove", (e) => {
      const rect = star.getBoundingClientRect();
      const isLeftHalf = e.clientX - rect.left < rect.width / 2;
      const rating = isLeftHalf ? (idx + 0.5) : (idx + 1);

      // 预览效果：临时设置填充
      stars.forEach((s, i) => {
        const starValue = i + 1;
        const fill = s.querySelector(".fill");

        if (starValue <= Math.floor(rating)) {
          fill.style.clipPath = "inset(0 0% 0 0)";
        } else if (starValue - 0.5 === rating) {
          fill.style.clipPath = "inset(0 50% 0 0)";
        } else {
          fill.style.clipPath = "inset(0 100% 0 0)";
        }
      });
    });

    // 点击时设置评分
    star.addEventListener("click", (e) => {
      const rect = star.getBoundingClientRect();
      const isLeftHalf = e.clientX - rect.left < rect.width / 2;
      const rating = isLeftHalf ? (idx + 0.5) : (idx + 1);

      currentMealRating = currentMealRating === rating ? 0 : rating;
      updateStarsDisplay(currentMealRating);
      mealRatingText.textContent = getRatingText(currentMealRating);
    });
  });

  // 鼠标离开时恢复已选中的状态
  mealRating.addEventListener("mouseleave", () => {
    updateStarsDisplay(currentMealRating);
  });
}

function updateMealRecords() {
  const today = getToday();
  chrome.storage.local.get(["mealRecords"], (data) => {
    const records = data.mealRecords || {};
    const todayMeals = records[today] || [];

    mealCount.textContent = todayMeals.length;

    if (todayMeals.length === 0) {
      mealRecordsList.innerHTML = '<div class="record-empty" style="text-align:center;color:var(--muted);padding:10px;">' + t("noMeal") + '</div>';
    } else {
      mealRecordsList.innerHTML = todayMeals.map((meal, index) => {
        const typeLabel = { breakfast: t("breakfast"), lunch: t("lunch"), dinner: t("dinner"), snack: t("snack") };
        const ratingStarsHtml = meal.rating ? getRatingStarsHtml(meal.rating) : "";
        const remarkHtml = meal.remark ? `<div class="meal-remark" style="font-size:10px;color:var(--muted);margin-top:3px;display:inline-flex;align-items:center;gap:3px;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis;"><span>📝</span><span>${meal.remark}</span></div>` : "";
        const ratingHtml = meal.rating ? `<span style="letter-spacing:0px;font-size:9px;display:inline-flex;align-items:center;gap:4px;">${ratingStarsHtml}<span>${getRatingText(meal.rating)}</span></span>` : "";

        // 饱腹感显示
        const fullnessLevels = t("fullnessLevels") || [];
        const fullnessHtml = meal.fullness ? `<span style="color:var(--muted);">🍽️ ${fullnessLevels[meal.fullness - 1] || ""}</span>` : "";

        // 标签显示（手动 + 自动识别）
        const tagsHtml = meal.tags && meal.tags.length > 0 ? meal.tags.map(tag => `<span style="display:inline-block;padding:1px 6px;border-radius:8px;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.2);color:var(--eat);font-size:10px;">${tag}</span>`).join("") : "";

        // 合并评分、饱腹感、标签到一行
        const metaParts = [ratingHtml, fullnessHtml, tagsHtml].filter(Boolean);
        const metaHtml = metaParts.length > 0 ? `<div class="meal-meta">${metaParts.join("")}</div>` : "";

        return `
          <div class="meal-item" data-index="${index}">
            <div class="meal-item-header">
              <span class="meal-type-tag ${meal.type}">${typeLabel[meal.type]}</span>
              ${isTimeShown("eat") ? `<span class="meal-time">${meal.time}</span>` : ""}
              <div class="meal-actions">
                <button class="meal-action-btn edit-meal" data-index="${index}" data-tooltip="editTitle">✏️</button>
                <button class="meal-action-btn delete-meal" data-index="${index}" data-tooltip="deleteTitle">🗑️</button>
              </div>
            </div>
            <span class="meal-content">${meal.content}</span>
            ${remarkHtml}
            ${metaHtml}
          </div>
        `;
      }).join("");

    }
  });
}

// 渲染饮食统计
function renderEatStats() {
  chrome.storage.local.get(["mealRecords"], (data) => {
    const records = data.mealRecords || {};
    const today = getToday();
    let count = 0;
    let ratingSum = 0;
    let ratingCount = 0;
    const typeDist = { breakfast: 0, lunch: 0, dinner: 0, snack: 0 };
    let streak = 0;

    if (eatStatsMode === "week") {
      const range = getWeekRange();
      const cur = new Date(range.start);
      const end = new Date(range.end);
      while (cur <= end) {
        const dateStr = formatDate(cur);
        const dayRecords = records[dateStr] || [];
        count += dayRecords.length;
        dayRecords.forEach(rec => {
          if (rec.rating) { ratingSum += rec.rating; ratingCount++; }
          if (rec.type) typeDist[rec.type] = (typeDist[rec.type] || 0) + 1;
        });
        cur.setDate(cur.getDate() + 1);
      }
      document.getElementById("eatStatsLabel").textContent = t('eatWeek');
    } else {
      const range = getMonthRange();
      const cur = new Date(range.start);
      const end = new Date(range.end);
      while (cur <= end) {
        const dateStr = formatDate(cur);
        const dayRecords = records[dateStr] || [];
        count += dayRecords.length;
        dayRecords.forEach(rec => {
          if (rec.rating) { ratingSum += rec.rating; ratingCount++; }
          if (rec.type) typeDist[rec.type] = (typeDist[rec.type] || 0) + 1;
        });
        cur.setDate(cur.getDate() + 1);
      }
      document.getElementById("eatStatsLabel").textContent = t('eatMonth');
    }

    document.getElementById("eatStatsCount").textContent = count;

    // 平均评分
    const avgRating = ratingCount > 0 ? (ratingSum / ratingCount).toFixed(1) : "--";
    const typeLabel = { breakfast: t("breakfast"), lunch: t("lunch"), dinner: t("dinner"), snack: t("snack") };
    const typeStr = Object.keys(typeDist).filter(k => typeDist[k] > 0).map(k => `${typeLabel[k]}:${typeDist[k]}`).join(" | ");

    // 连续记录天数
    const d = new Date(today);
    while (true) {
      const ds = formatDate(d);
      if (records[ds] && records[ds].length > 0) {
        streak++;
        d.setDate(d.getDate() - 1);
      } else {
        break;
      }
    }

    const detailEl = document.getElementById("eatStatsDetail");
    if (detailEl) {
      let row1 = "";
      let row2 = "";
      if (ratingCount > 0) {
        row1 += `<span class="eat-stat-tag">${t('eatStatAvgRating')}: <b>${avgRating}</b></span>`;
      }
      if (streak > 0) {
        row1 += `<span class="eat-stat-tag">${t('eatStatStreak')}: <b>${streak}</b> ${t('eatStatDays')}</span>`;
      }
      if (typeStr) {
        row2 += `<span class="eat-stat-tag eat-stat-tag-wide">${t('eatStatTypeDist')}: ${typeStr}</span>`;
      }
      detailEl.innerHTML = (row1 ? `<div class="eat-stats-row">${row1}</div>` : "") + (row2 ? `<div class="eat-stats-row">${row2}</div>` : "");
    }
  });
}

// 饮食统计切换
const eatWeekBtn = document.getElementById("eatWeekBtn");
const eatMonthBtn = document.getElementById("eatMonthBtn");

if (eatWeekBtn) {
  eatWeekBtn.addEventListener("click", () => {
    eatStatsMode = "week";
    eatWeekBtn.classList.add("active");
    eatMonthBtn.classList.remove("active");
    renderEatStats();
  });
}

if (eatMonthBtn) {
  eatMonthBtn.addEventListener("click", () => {
    eatStatsMode = "month";
    eatMonthBtn.classList.add("active");
    eatWeekBtn.classList.remove("active");
    renderEatStats();
  });
}

addMealBtn.addEventListener("click", () => {
  const content = mealInput.value.trim();
  if (!content) {
    showToast(t("toastInputMeal"));
    return;
  }

  const today = getToday();
  // 时间自动取当前时间，不再需要手动选择
  const time = new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
  const type = mealTypeSelect.value;
  const remark = "";  // 备注功能移至编辑弹窗
  const rating = currentMealRating;

  chrome.storage.local.get(["mealRecords"], (data) => {
    const records = data.mealRecords || {};
    if (!records[today]) records[today] = [];

    // 自动识别标签 + 手动选中的标签
    const autoTags = autoDetectTags(remark);
    const allTags = [...new Set([...selectedMealTags, ...autoTags])];

    records[today].push({
      content,
      time,
      type,
      remark,
      rating,
      fullness: selectedFullness || undefined,
      tags: allTags.length > 0 ? allTags : undefined,
      timestamp: Date.now()
    });

    persistRecords('mealRecords', records, () => {
      mealInput.value = "";
      currentMealRating = 0;
      if (mealRating) {
        mealRating.querySelectorAll(".star").forEach(s => {
          s.classList.remove("active");
          s.style.opacity = "0.3";
        });
      }
      if (mealRatingText) mealRatingText.textContent = t('ratingNone');

      selectedFullness = 0;
      clearMealTags();
      if (fullnessBtns) fullnessBtns.querySelectorAll(".fullness-btn").forEach(b => b.classList.remove("active"));
      
      renderEatCalendar();
      updateMealRecords();
      renderEatStats();
      showToast(t("toastMealAdded"), undoToastOpts());
    });
  });
});

mealInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") addMealBtn.click();
});

// ==================== 编辑弹窗 ====================
const editModal = document.getElementById("editModal");
const editModalTitle = document.getElementById("editModalTitle");
const editModalBody = document.getElementById("editModalBody");
const editModalClose = document.getElementById("editModalClose");

let currentEditDate = null;
let currentEditType = null;

editModalClose.addEventListener("click", () => hideEditModal());
editModal.addEventListener("click", (e) => {
  if (e.target === editModal) hideEditModal();
});

function showEditModal(title, dateStr, type) {
  currentEditDate = dateStr;
  currentEditType = type;
  editModalTitle.textContent = title;
  editModal.classList.add("show");
  // 弹窗内不显示滚动条（含 JS 条），开/关后刷新一次
  requestAnimationFrame(() => { if (window.updateCustomScrollbar) window.updateCustomScrollbar(); });
}

function hideEditModal() {
  editModal.classList.remove("show");
  currentEditDate = null;
  currentEditType = null;
  if (window.updateCustomScrollbar) window.updateCustomScrollbar();
}

// ==================== 吃 - 日历 ====================
const eatCalendarDays = document.getElementById("eatCalendarDays");
const eatCalendarTitle = document.getElementById("eatCalendarTitle");
let eatYear = new Date().getFullYear();
let eatMonth = new Date().getMonth();
let eatTooltipTimeout = null;

function renderEatCalendar() {
  const firstDay = new Date(eatYear, eatMonth, 1);
  const lastDay = new Date(eatYear, eatMonth + 1, 0);
  const startWeekday = safeGetDay(eatYear, eatMonth, 1);
  // 同步清空 + 渲染空格子 + 日期 cell（不依赖 storage，立刻生效）
  eatCalendarDays.innerHTML = "";
  for (let i = 0; i < startWeekday; i++) {
    const emptyCell = document.createElement("div");
    emptyCell.className = "day-cell empty";
    eatCalendarDays.appendChild(emptyCell);
  }
  const today = getToday();
  for (let day = 1; day <= lastDay.getDate(); day++) {
    const cell = document.createElement("div");
    const dateStr = `${eatYear}-${String(eatMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    cell.textContent = day;
    cell.className = "day-cell";
    cell.dataset.date = dateStr;
    if (dateStr === today) cell.classList.add("today");
    // 饮食页不显示经期标记
    eatCalendarDays.appendChild(cell);
  }
  eatCalendarTitle.textContent = t("yearMonth", { y: eatYear, m: eatMonth + 1 });

  // 异步补 records 样式 + tooltip/click 事件
  chrome.storage.local.get(["mealRecords"], (data) => {
    const records = data.mealRecords || {};

    for (let day = 1; day <= lastDay.getDate(); day++) {
      const dateStr = `${eatYear}-${String(eatMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const cell = eatCalendarDays.querySelector(`.day-cell[data-date="${dateStr}"]`);
      if (!cell) continue;
      if (records[dateStr] && records[dateStr].length > 0) {
        cell.classList.add("has-eat");
        // 按餐次添加着色类
        const types = [...new Set(records[dateStr].map(r => r.type))];
        if (types.length === 1) {
          cell.classList.add("meal-type-" + types[0]);
        } else if (types.length > 1) {
          cell.classList.add("meal-type-multi");
        }
      }
      cell.addEventListener("mouseenter", (e) => showEatTooltip(e, dateStr));
      cell.addEventListener("mouseleave", hideEatTooltip);
      cell.addEventListener("click", () => {
        hideEatTooltip();
        showEatEditModal(dateStr, records[dateStr] || []);
      });
    }
  });
}

// 快捷标签按钮：编辑弹窗的「补打卡 / 追加记录 / 编辑」三处共用同一份模板
function mealTagButtonsHtml(activeTags) {
  const allTags = t("mealTags") || [];
  const allEmojis = t("mealTagEmojis") || [];
  const active = activeTags || [];
  let html = allTags.map((tag, i) =>
    `<button class="edit-tag-btn${active.includes(tag) ? " active" : ""}" data-tag="${tag}">${allEmojis[i] || ""} ${tag}</button>`
  ).join("");
  customMealTags.forEach((ct) => {
    html += `<button class="edit-tag-btn${active.includes(ct.name) ? " active" : ""}" data-tag="${ct.name}" data-custom="1">${ct.emoji} ${ct.name}</button>`;
  });
  return html;
}

function showEatEditModal(dateStr, dayRecords) {
  const isToday = dateStr === getToday();
  const typeLabel = { breakfast: t("breakfast"), lunch: t("lunch"), dinner: t("dinner"), snack: t("snack") };
  showEditModal("🍽️ " + formatDateDisplay(dateStr) + " " + t("mealEditTitleSuffix"), dateStr, "eat");
  
  // 如果没有记录，显示添加表单
  if (!dayRecords || dayRecords.length === 0) {
    const now = new Date();
    const defaultTimeStr = `${String(now.getHours()).padStart(2,"0")}:${String(now.getMinutes()).padStart(2,"0")}`;
    
    // 补打卡初始时间：今天用当前时刻，补旧日期用该餐次的默认时间
    const initialMealType = getCurrentMealTypeByTime();
    const initialAddTime = isToday ? defaultTimeStr : (mealDefaultTimes[initialMealType] || defaultTimeStr);

    editModalBody.innerHTML = `
      <div class="edit-empty" style="margin-bottom: 12px;">${t('noMeal')}</div>
      <div class="edit-add-new-section" style="margin-top:0;">
      <div class="edit-add-title">${t('makeUpCheckin')}</div>
      <!-- 餐次+时间一行 -->
      <div class="edit-input-row" style="display:flex;align-items:center;gap:8px;">
        <select class="edit-type-select" id="eatAddType" style="flex:1;min-width:0;padding:6px 10px;">
          <option value="breakfast" ${initialMealType === 'breakfast' ? 'selected' : ''}>${t('breakfast')}</option>
          <option value="lunch" ${initialMealType === 'lunch' ? 'selected' : ''}>${t('lunch')}</option>
          <option value="dinner" ${initialMealType === 'dinner' ? 'selected' : ''}>${t('dinner')}</option>
          <option value="snack" ${initialMealType === 'snack' ? 'selected' : ''}>${t('snack')}</option>
        </select>
        ${isTimeShown("eat") ? `<input type="time" class="edit-input" id="eatAddTime" value="${initialAddTime}" style="width:110px;font-size:12px;padding:6px 8px;" />` : ""}
      </div>
      <!-- 内容+备注 -->
      <div class="edit-input-row">
        <input class="edit-input" type="text" id="eatAddContent" placeholder="${t('eatPlaceholder')}" style="font-size:12px;" />
      </div>
      <div class="edit-input-row">
        <input class="edit-input" type="text" id="eatAddRemark" placeholder="${t('remarkPlaceholder')}" maxlength="50" style="font-size:11px;" />
      </div>
      <!-- 评分+饱腹感一行 -->
      <div class="edit-input-row" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span style="font-size:11px;color:var(--muted);">${t('rateLabelShort')}：</span>
        <div class="rating-stars" id="eatAddRating" style="display:flex;gap:2px;">
          <span class="star" data-value="1" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:20px;width:20px;"><svg viewBox="0 0 24 24" width="16" height="16" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="16" height="16" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
          <span class="star" data-value="2" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:20px;width:20px;"><svg viewBox="0 0 24 24" width="16" height="16" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="16" height="16" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
          <span class="star" data-value="3" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:20px;width:20px;"><svg viewBox="0 0 24 24" width="16" height="16" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="16" height="16" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
          <span class="star" data-value="4" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:20px;width:20px;"><svg viewBox="0 0 24 24" width="16" height="16" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="16" height="16" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
          <span class="star" data-value="5" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:20px;width:20px;"><svg viewBox="0 0 24 24" width="16" height="16" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="16" height="16" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
        </div>
        <span class="rating-text" id="eatAddRatingText" style="font-size:10px;color:var(--eat);font-weight:600;">${t('ratingNone')}</span>
      </div>
      <!-- 饱腹感（与正常打卡一致） -->
      <div class="edit-input-row" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span style="font-size:11px;color:var(--muted);">${t('fullnessLabel')}：</span>
        <div class="edit-fullness-btns" id="eatAddFullnessBtns" style="display:flex;gap:2px;">
          ${(t('fullnessLevels') || []).map((lvl, i) => `<button class="edit-fullness-btn" data-level="${i+1}">${lvl}</button>`).join('')}
        </div>
        <input type="hidden" id="eatAddFullness" value="0" />
      </div>
      <!-- 快捷标签（与正常打卡一致） -->
      <div class="edit-input-row" style="margin-bottom:6px;">
        <span style="font-size:11px;color:var(--muted);display:block;margin-bottom:4px;">${t('mealTagsLabel')}</span>
        <div class="edit-tags-grid" id="eatAddTagsGrid" style="display:flex;flex-wrap:wrap;gap:3px;">
          ${mealTagButtonsHtml([])}
        </div>
      </div>
      <button class="edit-save-btn" id="eatAddBtn" style="background: var(--eat);font-size:12px;padding:6px 12px;">${t('makeUpCheckinBtn')}</button>
      </div>
    `;
    upgradeSelects(editModalBody); // 补打卡表单里的餐次下拉换成自定义样式
    // 切换餐次时带出对应默认时间；用户手动改过时间则不再自动覆盖
    const eatMakeupTypeEl = document.getElementById("eatAddType");
    const eatMakeupTimeEl = document.getElementById("eatAddTime");
    if (eatMakeupTimeEl) {
      eatMakeupTimeEl.addEventListener("input", () => { eatMakeupTimeEl.dataset.manual = "1"; });
    }
    if (eatMakeupTypeEl && eatMakeupTimeEl) {
      eatMakeupTypeEl.addEventListener("change", () => {
        if (eatMakeupTimeEl.dataset.manual === "1") return;
        eatMakeupTimeEl.value = mealDefaultTimes[eatMakeupTypeEl.value] || defaultTimeStr;
      });
    }

    // 评价星级交互（5颗星，支持半星）
    const addRatingStars = document.querySelectorAll("#eatAddRating .star");
    let addRating = 0;

    function updateAddStarsDisplay(rating) {
      addRatingStars.forEach((star, idx) => {
        const starValue = idx + 1;
        const fill = star.querySelector(".fill");
        if (rating === 0) {
          fill.style.clipPath = "inset(0 100% 0 0)";
        } else if (starValue <= Math.floor(rating)) {
          fill.style.clipPath = "inset(0 0% 0 0)";
        } else if (starValue - 0.5 === rating) {
          fill.style.clipPath = "inset(0 50% 0 0)";
        } else {
          fill.style.clipPath = "inset(0 100% 0 0)";
        }
      });
    }

    if (addRatingStars.length > 0) {
      addRatingStars.forEach((star, idx) => {
        star.addEventListener("mousemove", (e) => {
          const rect = star.getBoundingClientRect();
          const isLeftHalf = e.clientX - rect.left < rect.width / 2;
          const rating = isLeftHalf ? (idx + 0.5) : (idx + 1);
          addRatingStars.forEach((s, i) => {
            const starValue = i + 1;
            const fill = s.querySelector(".fill");
            if (starValue <= Math.floor(rating)) {
              fill.style.clipPath = "inset(0 0% 0 0)";
            } else if (starValue - 0.5 === rating) {
              fill.style.clipPath = "inset(0 50% 0 0)";
            } else {
              fill.style.clipPath = "inset(0 100% 0 0)";
            }
          });
        });

        star.addEventListener("click", (e) => {
          const rect = star.getBoundingClientRect();
          const isLeftHalf = e.clientX - rect.left < rect.width / 2;
          const rating = isLeftHalf ? (idx + 0.5) : (idx + 1);
          addRating = addRating === rating ? 0 : rating;
          updateAddStarsDisplay(addRating);
          document.getElementById("eatAddRatingText").textContent = getRatingText(addRating);
        });
    });

    // 鼠标离开时恢复已选中的状态
    const eatAddRatingContainer = document.getElementById("eatAddRating");
    if (eatAddRatingContainer) {
      eatAddRatingContainer.addEventListener("mouseleave", () => {
        updateAddStarsDisplay(addRating);
      });
    }

    // 饱腹感交互（补打卡表单，与正常打卡一致）
    const addFullnessContainer = document.getElementById("eatAddFullnessBtns");
    if (addFullnessContainer) {
      addFullnessContainer.querySelectorAll(".edit-fullness-btn").forEach(btn => {
        btn.addEventListener("click", () => {
          const level = parseInt(btn.dataset.level);
          const currentLevel = parseInt(document.getElementById("eatAddFullness").value) || 0;
          const newLevel = currentLevel === level ? 0 : level;
          document.getElementById("eatAddFullness").value = newLevel;
          addFullnessContainer.querySelectorAll(".edit-fullness-btn").forEach(b => {
            b.classList.toggle("active", parseInt(b.dataset.level) === newLevel);
          });
        });
      });
    }

    // 快捷标签交互（补打卡表单）
    const addTagsContainer = document.getElementById("eatAddTagsGrid");
    if (addTagsContainer) {
      addTagsContainer.querySelectorAll(".edit-tag-btn").forEach(btn => {
        btn.addEventListener("click", () => btn.classList.toggle("active"));
      });
    }
  }
    
    // 根据当前时间自动识别餐次
    const eatAddTypeEl = document.getElementById("eatAddType");
    if (eatAddTypeEl) {
      eatAddTypeEl.value = getCurrentMealTypeByTime();
    }

    document.getElementById("eatAddBtn").addEventListener("click", () => {
      const type = document.getElementById("eatAddType").value;
      const content = document.getElementById("eatAddContent").value.trim();
      if (!content) { showToast(t("toastInputMeal")); return; }

      // 获取时间：优先用时间输入框的值
      let recordTime;
      const timeVal = document.getElementById("eatAddTime")?.value || "";
      if (timeVal) {
        const [h, m] = timeVal.split(":");
        recordTime = `${h.padStart(2,"0")}:${m.padStart(2,"0")}`;
      } else {
        recordTime = new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
      }

      // 获取备注和评价
      const remark = document.getElementById("eatAddRemark") ? document.getElementById("eatAddRemark").value.trim() : "";
      const rating = addRating || 0;
      // 饱腹感与快捷标签（与正常打卡同样入库）
      const fullnessEl = document.getElementById("eatAddFullness");
      const fullness = fullnessEl ? (parseInt(fullnessEl.value) || 0) : 0;
      const addTagsGrid = document.getElementById("eatAddTagsGrid");
      const tags = addTagsGrid
        ? Array.from(addTagsGrid.querySelectorAll(".edit-tag-btn.active")).map(b => b.dataset.tag)
        : [];

      chrome.storage.local.get(["mealRecords"], (data) => {
        const records = data.mealRecords || {};
        if (!records[dateStr]) records[dateStr] = [];
        const newRec = {
          content,
          time: recordTime,
          type,
          remark,
          rating,
          timestamp: Date.now(),
          isBackfill: !isToday
        };
        if (fullness > 0) newRec.fullness = fullness;
        if (tags.length > 0) newRec.tags = tags;
        records[dateStr].push(newRec);
        persistRecords('mealRecords', records, () => {
          showToast(isToday ? t('toastMealAdded') : "🍽️ " + t('makeUpCheckinSuccess'), undoToastOpts());
          renderEatCalendar();
          updateMealRecords();
          chrome.storage.local.get(["mealRecords"], (d) => {
            showEatEditModal(dateStr, d.mealRecords[dateStr] || []);
          });
        });
      });
    });
    return;
  }
  
  // 解析记录时间，用于时间选择器的默认值
  function parseRecordTime(timeStr) {
    if (!timeStr || timeStr === t("makeUpCheckin")) return "";
    const match = timeStr.match(/(\d{1,2}):(\d{2})/);
    if (match) return `${match[1].padStart(2,"0")}:${match[2]}`;
    return "";
  }

  editModalBody.innerHTML = dayRecords.map((rec, idx) => {
    const parsedTime = parseRecordTime(rec.time);
    const ratingStarsHtml = rec.rating ? getRatingStarsHtml(rec.rating) : t('ratingNone');
    const remarkHtml = rec.remark ? `📝 ${rec.remark}` : t('noRemark');
    return `
    <div class="edit-record-item" data-index="${idx}">
      <!-- 默认预览（非编辑状态） -->
      <div id="eatPreview${idx}">
        <div class="edit-record-header">
          <span class="edit-record-time">${typeLabel[rec.type] || ""}${isTimeShown("eat") ? " " + rec.time : ""}</span>
          <div class="edit-record-actions">
            <button class="edit-btn-edit" data-action="edit-eat" data-index="${idx}">${t('edit')}</button>
            <button class="edit-btn-delete" data-action="delete-eat" data-index="${idx}">${t('delete')}</button>
          </div>
        </div>
        <div class="edit-record-content" id="eatContent${idx}" style="font-size:15px;font-weight:600;color:var(--text);margin-bottom:8px;">
          ${rec.content}
        </div>
        <div style="font-size:11px;color:var(--muted);background:rgba(0,0,0,0.03);border-radius:6px;padding:8px 10px;margin-bottom:0;">
          <div style="margin-bottom:3px;">📝 ${t('remarkLabel')}: ${remarkHtml}</div>
          <div style="margin-bottom:3px;">⭐ ${t('rateLabelShort')}: <span style="display:inline-flex;align-items:center;gap:4px;">${ratingStarsHtml}</span></div>
          ${rec.fullness ? `<div style="margin-bottom:3px;">🍽️ ${t('fullnessLabel')}: ${t('fullnessLevels')[rec.fullness - 1] || ""}</div>` : ''}
          ${rec.tags && rec.tags.length > 0 ? `<div>🔖 ${t('autoTagHint')}: ${rec.tags.map(tag => `<span style="display:inline-block;padding:1px 6px;border-radius:8px;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.2);color:var(--eat);font-size:10px;margin-right:3px;">${tag}</span>`).join("")}</div>` : ''}
        </div>
      </div>
      <!-- 编辑表单（编辑状态下替换预览） -->
      <div class="edit-form-wrap" id="eatEditWrap${idx}" style="display:none;">
        <div class="edit-input-row" style="display:flex;align-items:center;gap:6px;">
          <select class="edit-type-select" id="eatEditType${idx}" style="flex:1;min-width:0;padding:5px 8px;font-size:12px;">
            <option value="breakfast" ${rec.type === 'breakfast' ? 'selected' : ''}>${t('breakfast')}</option>
            <option value="lunch" ${rec.type === 'lunch' ? 'selected' : ''}>${t('lunch')}</option>
            <option value="dinner" ${rec.type === 'dinner' ? 'selected' : ''}>${t('dinner')}</option>
            <option value="snack" ${rec.type === 'snack' ? 'selected' : ''}>${t('snack')}</option>
          </select>
          ${isTimeShown("eat") ? `<input type="time" class="edit-input" id="eatEditTime${idx}" value="${parsedTime}" style="width:100px;font-size:12px;padding:5px 6px;" />` : ""}
          <button class="edit-btn-delete" data-action="delete-eat" data-index="${idx}" style="padding:4px 8px;font-size:11px;flex-shrink:0;">${t('delete')}</button>
        </div>
        <div class="edit-input-row" style="margin-bottom:4px;">
          <input class="edit-input" type="text" id="eatEditContent${idx}" value="${rec.content}" placeholder="${t('eatPlaceholder')}" style="font-size:14px;font-weight:600;" />
        </div>
        <div class="edit-input-row" style="margin-bottom:4px;">
          <input class="edit-input edit-input-sm" type="text" id="eatEditRemark${idx}" value="${rec.remark || ''}" placeholder="${t('remarkPlaceholder')}" maxlength="50" />
        </div>
        <div class="edit-input-row" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px;">
          <div class="edit-rating-stars" id="eatEditRatingStars${idx}" style="display:flex;gap:0;">
            <span class="edit-star" data-value="1" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:16px;width:16px;"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="edit-fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
            <span class="edit-star" data-value="2" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:16px;width:16px;"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="edit-fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
            <span class="edit-star" data-value="3" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:16px;width:16px;"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="edit-fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
            <span class="edit-star" data-value="4" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:16px;width:16px;"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="edit-fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
            <span class="edit-star" data-value="5" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:16px;width:16px;"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="edit-fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
          </div>
          <span class="edit-rating-text" id="eatEditRatingText${idx}" style="font-size:9px;color:var(--eat);font-weight:600;min-width:24px;">${getRatingText(rec.rating)}</span>
          <input type="hidden" id="eatEditRating${idx}" value="${rec.rating || 0}" />
          <div class="edit-fullness-btns" id="eatEditFullnessBtns${idx}" style="display:flex;gap:2px;">
            ${(t('fullnessLevels') || []).map((lvl, i) => `<button class="edit-fullness-btn ${(rec.fullness || 0) === i+1 ? 'active' : ''}" data-level="${i+1}">${lvl}</button>`).join('')}
          </div>
          <input type="hidden" id="eatEditFullness${idx}" value="${rec.fullness || 0}" />
        </div>
        <div class="edit-input-row" style="margin-bottom:6px;">
          <div class="edit-tags-grid" id="eatEditTagsGrid${idx}" style="display:flex;flex-wrap:wrap;gap:3px;">
            ${mealTagButtonsHtml(rec.tags)}
          </div>
        </div>
        <div style="display:flex;gap:8px;margin-top:0;">
          <button class="edit-save-btn" data-action="cancel-eat" data-index="${idx}" style="flex:1;background:rgba(127,127,127,0.18);color:var(--text);box-shadow:none;">${t('cancel')}</button>
          <button class="edit-save-btn edit-save-btn-primary" data-action="save-eat" data-index="${idx}" style="flex:2;">💾 ${t('saveEdit')}</button>
        </div>
      </div>
    </div>
  `;
  }).join("") + `
    <!-- 追加新记录区域 -->
    <div class="edit-add-new-section" style="margin-top:10px;padding:14px;">
      <div class="edit-add-title">
        ${t('appendRecord')}
      </div>
      <!-- 餐次+时间一行 -->
      <div class="edit-input-row" style="display:flex;align-items:center;gap:8px;">
        <select class="edit-type-select" id="eatAppendType" style="flex:1;min-width:0;padding:6px 10px;">
          <option value="breakfast">${t('breakfast')}</option>
          <option value="lunch">${t('lunch')}</option>
          <option value="dinner">${t('dinner')}</option>
          <option value="snack">${t('snack')}</option>
        </select>
        ${isTimeShown("eat") ? `<input type="time" class="edit-input" id="eatAppendTime" value="${new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" })}" style="width:110px;font-size:12px;padding:6px 8px;" />` : ""}
      </div>
      <div class="edit-input-row">
        <input class="edit-input" type="text" id="eatAppendContent" placeholder="${t('eatPlaceholder')}" style="font-size:12px;" />
      </div>
      <div class="edit-input-row">
        <input class="edit-input" type="text" id="eatAppendRemark" placeholder="${t('remarkPlaceholder')}" maxlength="50" style="font-size:11px;" />
      </div>
      <!-- 评分 -->
      <div class="edit-input-row" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <div class="edit-rating-stars" id="eatAppendRatingStars" style="display:flex;gap:0;">
          <span class="edit-star" data-value="1" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:16px;width:16px;"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="edit-fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
          <span class="edit-star" data-value="2" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:16px;width:16px;"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="edit-fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
          <span class="edit-star" data-value="3" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:16px;width:16px;"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="edit-fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
          <span class="edit-star" data-value="4" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:16px;width:16px;"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="edit-fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
          <span class="edit-star" data-value="5" style="position:relative;cursor:pointer;color:#e0e0e0;user-select:none;display:flex;align-items:center;justify-content:center;height:16px;width:16px;"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="edit-fill" style="position:absolute;top:0;left:0;width:100%;height:100%;color:#F59E0B;pointer-events:none;display:flex;align-items:center;justify-content:center;clip-path:inset(0 100% 0 0);"><svg viewBox="0 0 24 24" width="13" height="13" style="display:block;flex-shrink:0;"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg></span></span>
        </div>
        <span class="edit-rating-text" id="eatAppendRatingText" style="font-size:9px;color:var(--eat);font-weight:600;min-width:24px;">${getRatingText(0)}</span>
        <input type="hidden" id="eatAppendRating" value="0" />
        <div class="edit-fullness-btns" id="eatAppendFullnessBtns" style="display:flex;gap:2px;">
          ${(t('fullnessLevels') || []).map((lvl, i) => `<button class="edit-fullness-btn" data-level="${i+1}">${lvl}</button>`).join('')}
        </div>
        <input type="hidden" id="eatAppendFullness" value="0" />
      </div>
      <!-- 标签 -->
      <div class="edit-input-row" style="margin-bottom:6px;">
        <span style="font-size:11px;color:var(--muted);display:block;margin-bottom:4px;">${t('mealTagsLabel')}</span>
        <div class="edit-tags-grid" id="eatAppendTagsGrid" style="display:flex;flex-wrap:wrap;gap:3px;">
          ${mealTagButtonsHtml([])}
        </div>
      </div>
      <button class="edit-save-btn" id="eatAppendBtn" style="background:var(--eat);font-size:12px;padding:6px 12px;">${t('appendRecordBtn')}</button>
    </div>
  `;
  upgradeSelects(editModalBody); // 每条记录的编辑表单 + 追加重置表单里的餐次下拉

  // 追加按钮事件
  document.getElementById("eatAppendBtn").addEventListener("click", () => {
    // 绑定评分星标交互（仅绑一次）
    const appendStarContainer = document.getElementById("eatAppendRatingStars");
    if (appendStarContainer && !appendStarContainer.dataset.bound) {
      appendStarContainer.dataset.bound = "1";
      let appendRating = 0;
      function updateAppendStars(rating) {
        appendStarContainer.querySelectorAll(".edit-star").forEach((star, i) => {
          const starValue = i + 1;
          const fill = star.querySelector(".edit-fill");
          if (rating === 0 || starValue > Math.floor(rating) + (rating % 1 >= 0.5 ? 1 : 0)) {
            fill.style.clipPath = "inset(0 100% 0 0)";
          } else {
            fill.style.clipPath = "inset(0 0% 0 0)";
          }
        });
      }
      appendStarContainer.querySelectorAll(".edit-star").forEach((star, starIdx) => {
        star.addEventListener("click", () => {
          const rating = starIdx + 1;
          appendRating = appendRating === rating ? 0 : rating;
          document.getElementById("eatAppendRating").value = appendRating;
          updateAppendStars(appendRating);
          document.getElementById("eatAppendRatingText").textContent = getRatingText(appendRating);
        });
      });
    }
    // 绑定饱腹感交互
    const appendFullnessContainer = document.getElementById("eatAppendFullnessBtns");
    if (appendFullnessContainer && !appendFullnessContainer.dataset.bound) {
      appendFullnessContainer.dataset.bound = "1";
      appendFullnessContainer.querySelectorAll(".edit-fullness-btn").forEach(btn => {
        btn.addEventListener("click", () => {
          const level = parseInt(btn.dataset.level);
          const currentLevel = parseInt(document.getElementById("eatAppendFullness").value) || 0;
          const newLevel = currentLevel === level ? 0 : level;
          document.getElementById("eatAppendFullness").value = newLevel;
          appendFullnessContainer.querySelectorAll(".edit-fullness-btn").forEach(b => {
            b.classList.toggle("active", parseInt(b.dataset.level) === newLevel);
          });
        });
      });
    }
    // 绑定标签交互
    const appendTagsContainer = document.getElementById("eatAppendTagsGrid");
    if (appendTagsContainer && !appendTagsContainer.dataset.bound) {
      appendTagsContainer.dataset.bound = "1";
      appendTagsContainer.querySelectorAll(".edit-tag-btn").forEach(btn => {
        btn.addEventListener("click", () => {
          btn.classList.toggle("active");
        });
      });
    }

    const type = document.getElementById("eatAppendType").value;
    const content = document.getElementById("eatAppendContent").value.trim();
    const remark = document.getElementById("eatAppendRemark")?.value.trim() || "";
    if (!content) { showToast(t("toastInputMeal")); return; }

    // 获取时间：优先用时间输入框的值
    let recordTime;
    const timeVal = document.getElementById("eatAppendTime")?.value || "";
    if (timeVal) {
      const [h, m] = timeVal.split(":");
      recordTime = `${h.padStart(2,"0")}:${m.padStart(2,"0")}`;
    } else {
      recordTime = new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
    }

    chrome.storage.local.get(["mealRecords"], (data) => {
      const records = data.mealRecords || {};
      if (!records[dateStr]) records[dateStr] = [];
      const appendRating = parseInt(document.getElementById("eatAppendRating").value) || 0;
      const appendFullness = parseInt(document.getElementById("eatAppendFullness").value) || 0;
      const appendTags = Array.from(document.querySelectorAll("#eatAppendTagsGrid .edit-tag-btn.active")).map(b => b.dataset.tag);
      records[dateStr].push({ content, time: recordTime, type, remark, rating: appendRating, fullness: appendFullness, tags: appendTags, timestamp: Date.now(), isBackfill: !isToday });
      persistRecords('mealRecords', records, () => {
        showToast(isToday ? t('toastMealAdded') : "🍽️ " + t('makeUpCheckinSuccess'), undoToastOpts());
        document.getElementById("eatAppendContent").value = "";
        document.getElementById("eatAppendRemark").value = "";
        document.getElementById("eatAppendRating").value = "0";
        document.getElementById("eatAppendRatingText").textContent = getRatingText(0);
        document.getElementById("eatAppendFullness").value = "0";
        document.querySelectorAll("#eatAppendRatingStars .edit-fill").forEach(f => f.style.clipPath = "inset(0 100% 0 0)");
        document.querySelectorAll("#eatAppendFullnessBtns .edit-fullness-btn").forEach(b => {
          b.classList.remove("active");
        });
        document.querySelectorAll("#eatAppendTagsGrid .edit-tag-btn.active").forEach(b => {
          b.classList.remove("active");
        });
        renderEatCalendar();
        updateMealRecords();
        chrome.storage.local.get(["mealRecords"], (d) => {
          showEatEditModal(dateStr, d.mealRecords[dateStr] || []);
        });
      });
    });
  });
}



function saveEatRecord(idx) {
  const newType = document.getElementById("eatEditType" + idx).value;
  const newContent = document.getElementById("eatEditContent" + idx).value.trim();
  const newTime = document.getElementById("eatEditTime" + idx)?.value || "";
  const newRemark = document.getElementById("eatEditRemark" + idx).value.trim();
  const newRating = parseInt(document.getElementById("eatEditRating" + idx).value) || 0;
  const newFullness = parseInt(document.getElementById("eatEditFullness" + idx).value) || 0;

  if (!newContent) {
    showToast(t("toastInputEmpty"));
    return;
  }

  // 处理时间格式：时间输入框不存在时保留原时间，不覆盖
  let recordTime = newTime;
  if (recordTime) {
    const [h, m] = recordTime.split(":");
    recordTime = `${h.padStart(2,"0")}:${m.padStart(2,"0")}`;
  }

  chrome.storage.local.get(["mealRecords"], (data) => {
    const records = data.mealRecords || {};
    if (records[currentEditDate] && records[currentEditDate][idx]) {
      records[currentEditDate][idx].type = newType;
      records[currentEditDate][idx].content = newContent;
      records[currentEditDate][idx].time = recordTime || records[currentEditDate][idx].time || new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
      records[currentEditDate][idx].remark = newRemark || undefined;
      records[currentEditDate][idx].rating = newRating || undefined;
      records[currentEditDate][idx].fullness = newFullness || undefined;
      persistRecords('mealRecords', records, () => {
        showToast(t("toastEditSuccess"), undoToastOpts());
        renderEatCalendar();
        updateMealRecords();
        chrome.storage.local.get(["mealRecords"], (d) => {
          if (d.mealRecords && d.mealRecords[currentEditDate]) {
            showEatEditModal(currentEditDate, d.mealRecords[currentEditDate]);
          }
        });
      });
    }
  });
}

function deleteEatRecord(idx, dateStr) {
  showConfirm(t("confirmDeleteRecord"), () => {
    const targetDate = dateStr || currentEditDate;
    const isModal = !dateStr;

    _deleteRecordFromStorage("mealRecords", targetDate, idx, (records, targetDate, isEmpty) => {
      showToast(t("toastDeleteSuccess"), undoToastOpts());
      renderEatCalendar();
      updateMealRecords();
      if (isModal) {
        if (isEmpty) {
          hideEditModal();
        } else {
          showEatEditModal(targetDate, records[targetDate]);
        }
      }
    });
  });
}

function showEatTooltip(e, dateStr) {
  clearTimeout(eatTooltipTimeout);
  eatTooltipTimeout = setTimeout(() => {
    chrome.storage.local.get(["mealRecords"], (data) => {
      const records = data.mealRecords || {};
      const dayRecords = records[dateStr] || [];
      document.getElementById("tooltipDate").textContent = formatDateDisplay(dateStr);
      const countEl = document.getElementById("tooltipCount");
      countEl.textContent = '🍽️ ' + dayRecords.length + t('times');
      countEl.classList.remove("pee-count");
      countEl.classList.add("eat-count");
      
      // 恢复tooltip主题色
      const headerEl = document.querySelector(".tooltip-header");
      if (headerEl) headerEl.style.borderBottomColor = "rgba(245,158,11,0.2)";
      
      if (dayRecords.length > 0) {
        const typeLabel = { breakfast: t("breakfast"), lunch: t("lunch"), dinner: t("dinner"), snack: t("snack") };
        const fullnessLevels = t("fullnessLevels") || [];
        document.getElementById("tooltipRecords").innerHTML = dayRecords.map((rec, i) => {
          const ratingHtml = rec.rating ? getRatingStarsHtml(rec.rating) : "";
          const remarkHtml = rec.remark ? `📝 ${rec.remark}` : `📝 ${t('noRemark')}`;
          const fullnessHtml = rec.fullness ? `🍽️ ${t('fullnessLabel')}: ${fullnessLevels[rec.fullness - 1] || ""}` : "";
          return `
            <div class="tooltip-record">
              <div class="tooltip-record-time">${typeLabel[rec.type] || ""}${isTimeShown("eat") ? " " + rec.time : ""}</div>
              <div class="tooltip-record-remark">${rec.content}</div>
              <div class="tooltip-record-detail">
                ${ratingHtml ? `<span class="tooltip-record-rating">⭐ ${t('rateLabelShort')}: ${ratingHtml}</span>` : ''}
                ${fullnessHtml ? `<span class="tooltip-record-fullness">${fullnessHtml}</span>` : ''}
                <span class="tooltip-record-remark-text">${remarkHtml}</span>
              </div>
            </div>
          `;
        }).join("");
      } else {
        document.getElementById("tooltipRecords").innerHTML = '<div class="tooltip-empty">' + t('tooltipEmptyMeal') + '</div>';
      }
      
      positionTooltip(e);
      activeTooltipDate = dateStr;
      activeTooltipType = "eat";
      document.getElementById("tooltip").classList.remove("tip-todo");
      document.getElementById("tooltip").classList.add("show");
    });
  }, 100);
}

function hideEatTooltip(e) {
  clearTimeout(eatTooltipTimeout);
  if (e && tooltipEl.contains(e.relatedTarget)) return;
  tooltipHideTimeout = setTimeout(() => {
    document.getElementById("tooltip").classList.remove("show");
  }, 200);
}

document.getElementById("eatPrevMonth").addEventListener("click", () => {
  eatMonth--;
  if (eatMonth < 0) { eatMonth = 11; eatYear--; }
  renderEatCalendar();
});

document.getElementById("eatNextMonth").addEventListener("click", () => {
  eatMonth++;
  if (eatMonth > 11) { eatMonth = 0; eatYear++; }
  renderEatCalendar();
});

// ==================== 喝 - 喝水提醒 ====================
const DEFAULT_MINUTES = 30;

const timerEl       = document.getElementById("timer");
const hintEl        = document.getElementById("nextHint");
const drinkBtn      = document.getElementById("drinkBtn");
const resetBtn      = document.getElementById("resetBtn");
const intervalSelect= document.getElementById("intervalSelect");
const customRow     = document.getElementById("customRow");
const customIntervalValue = document.getElementById("customIntervalValue");
const customIntervalUnit  = document.getElementById("customIntervalUnit");
const customApplyBtn      = document.getElementById("customApplyBtn");
const timerToggle   = document.getElementById("timerToggle");
const notifToggle   = document.getElementById("notifToggle");
const timerStatus   = document.getElementById("timerStatus");
const notifStatus   = document.getElementById("notifStatus");
const progressBar   = document.getElementById("progressBar");

let intervalMinutes = DEFAULT_MINUTES;
let customMinutes = DEFAULT_MINUTES;
let tickHandle = null;
let isRunning = false;

function clamp(n, min, max) { return Math.max(min, Math.min(max, n)); }
const PRESET_MINUTES = [15, 30, 45, 60];

function getIntervalText(mins) {
  if (mins % 60 === 0) return t('remindEveryHour', { n: mins / 60 });
  else if (mins >= 1) return t('remindEveryMin', { n: mins });
  else return t('remindEverySec', { n: Math.round(mins * 60) });
}

function formatMMSS(sec) {
  const s = Math.max(0, Math.floor(sec));
  return String(Math.floor(s / 60)).padStart(2,"0") + ":" + String(s % 60).padStart(2,"0");
}

function calcRemaining(alarmStartTime, intervalMins) {
  const elapsed = (Date.now() - alarmStartTime) / 1000;
  const total = intervalMins * 60;
  return Math.max(0, total - (elapsed % total));
}

function render(remainingSec) {
  timerEl.textContent = formatMMSS(remainingSec);
  const ratio = (intervalMinutes * 60) > 0 ? remainingSec / (intervalMinutes * 60) : 0;
  progressBar.style.width = clamp(ratio * 100, 0, 100) + "%";
}

function applyRunningUI(running) {
  isRunning = running;
  timerToggle.checked = running;
  timerStatus.textContent = running ? t('timerRunning') : t('timerNotRunning');
  drinkBtn.disabled = !running;
  resetBtn.disabled = !running;
  if (running) {
    timerEl.classList.remove("paused");
    progressBar.classList.remove("paused");
  } else {
    timerEl.classList.add("paused");
    progressBar.classList.add("paused");
    timerEl.textContent = "--:--";
    progressBar.style.width = "100%";
    hintEl.textContent = t('timerHintOff');
    if (tickHandle) { clearInterval(tickHandle); tickHandle = null; }
  }
}

function startDisplayTicker(alarmStartTime) {
  if (tickHandle) clearInterval(tickHandle);
  
  tickHandle = setInterval(() => {
    const remaining = calcRemaining(alarmStartTime, intervalMinutes);
    render(remaining);
  }, 1000);
}

function applyNotifUI(enabled) {
  notifToggle.checked = enabled;
  notifStatus.textContent = enabled ? t('notifOn') : t('notifOff');
}

function showCustomRow(show) {
  if (!customRow) return;
  customRow.classList.toggle("show", !!show);
}

function minutesFromCustomInput() {
  const v = Number(customIntervalValue.value);
  const unit = customIntervalUnit.value;
  if (!Number.isFinite(v) || v <= 0) return null;
  let minutes = unit === "hours" ? v * 60 : unit === "minutes" ? v : v / 60;
  const rounded = Math.round(minutes * 100) / 100;
  if (!Number.isFinite(rounded) || rounded <= 0) return null;
  return clamp(rounded, 0.0167, 24 * 60);
}

function syncCustomInputsFromMinutes(mins) {
  const m = clamp(Number(mins) || DEFAULT_MINUTES, 0.0167, 24 * 60);
  if (m % 1 === 0) {
    customIntervalUnit.value = "minutes";
    customIntervalValue.value = String(m);
  } else {
    customIntervalUnit.value = "seconds";
    customIntervalValue.value = String(Math.round(m * 60));
  }
}

async function requestNotifPermission() {
  // Chrome Extension 不需要请求通知权限
  // 权限已在 manifest.json 中声明
  if (chrome.notifications) {
    return true;
  }
  return false;
}

function initDrinkTimer() {
  chrome.storage.local.get(["intervalMinutes", "customMinutes", "alarmStartTime", "timerRunning", "notifEnabled"], (data) => {
    intervalMinutes = data.intervalMinutes || DEFAULT_MINUTES;
    customMinutes = data.customMinutes || data.intervalMinutes || DEFAULT_MINUTES;
    const running = !!data.timerRunning;
    const notifOn = !!data.notifEnabled;
    const isPreset = PRESET_MINUTES.includes(Number(intervalMinutes));
    if (isPreset) {
      const opt = intervalSelect.querySelector(`option[value="${intervalMinutes}"]`);
      if (opt) opt.selected = true;
      showCustomRow(false);
    } else {
      intervalSelect.value = "custom";
      showCustomRow(true);
      syncCustomInputsFromMinutes(intervalMinutes);
    }
    applyNotifUI(notifOn);
    applyRunningUI(running);
    if (running && data.alarmStartTime) {
      const remaining = calcRemaining(data.alarmStartTime, intervalMinutes);
      hintEl.textContent = getIntervalText(intervalMinutes);
      render(remaining);
      startDisplayTicker(data.alarmStartTime);
    }
  });
}

function updateDrinkUI() {
  // Refresh the drink page UI without reinitializing everything
  chrome.storage.local.get(["timerRunning", "alarmStartTime", "intervalMinutes"], (data) => {
    const running = !!data.timerRunning;
    if (running && data.alarmStartTime) {
      const remaining = calcRemaining(data.alarmStartTime, data.intervalMinutes || intervalMinutes);
      hintEl.textContent = getIntervalText(data.intervalMinutes || intervalMinutes);
      render(remaining);
    }
  });
  updateDrinkStats();
  renderDrinkCalendar();
}

function updateDrinkStats() {
  // 先从 storage 读取数据，如果主数据丢失，尝试从备份恢复
  chrome.storage.local.get(["drinkRecords", "drinkRecordsBackup"], (data) => {
    // 检查主数据是否真的存在（hasOwnProperty 可以区分"key不存在"和"key存在但值为undefined"）
    const mainDataExists = data.hasOwnProperty("drinkRecords");
    const backupDataExists = data.hasOwnProperty("drinkRecordsBackup");

    let records = data.drinkRecords || {};
    const backup = data.drinkRecordsBackup || {};

    // 数据完整性检查：只有主数据确实不存在（而不是存在但为空），才从备份恢复
    if (!mainDataExists && backupDataExists && Object.keys(backup).length > 0) {
      // 主数据丢失，从备份恢复
      console.warn("[喝水统计] 主数据丢失，从备份恢复");
      records = backup;
      // 恢复主数据
      chrome.storage.local.set({ drinkRecords: records }, () => {
        console.log("[喝水统计] 从备份恢复主数据成功");
      });
    } else if (mainDataExists) {
      // 主数据存在，更新备份（确保备份是最新的）
      chrome.storage.local.set({ drinkRecordsBackup: records }, () => {});
    }

    const todayCount = records[getToday()] ? records[getToday()].length : 0;

    let weekCount = 0;
    const wRange = getWeekRange();
    let wc = new Date(wRange.start);
    while (wc <= wRange.end) {
      weekCount += (records[formatDate(wc)] || []).length;
      wc.setDate(wc.getDate() + 1);
    }

    let monthCount = 0;
    const mRange = getMonthRange();
    let mc = new Date(mRange.start);
    while (mc <= mRange.end) {
      monthCount += (records[formatDate(mc)] || []).length;
      mc.setDate(mc.getDate() + 1);
    }

    document.getElementById("drinkStatsRow").innerHTML =
      `<div class="drink-stat-item"><div class="drink-stat-label">${t("today")}</div><div class="drink-stat-val editable" id="drinkTodayCount" data-tooltip="adjustDrink">${todayCount}</div></div>` +
      `<div class="drink-stat-item"><div class="drink-stat-label">${t("week")}</div><div class="drink-stat-val">${weekCount}</div></div>` +
      `<div class="drink-stat-item"><div class="drink-stat-label">${t("month")}</div><div class="drink-stat-val">${monthCount}</div></div>`;

    // 绑定今日数字点击事件
    const todayEl = document.getElementById("drinkTodayCount");
    if (todayEl) {
      todayEl.addEventListener("click", openDrinkCounter);
    }

    // 喝水卡片没有周/月切换，用「本月」标注（与下方「本月」累计一致）
    // 柱子用「在卡片底上可读」的主色变体（--primary-text，仅自定义主题提供）：
    // 深色主题里主色本身常和卡片底色接近，直接用 --primary 画出来会发灰发淡。
    const bodyStyles = getComputedStyle(document.body);
    renderTrend("drinkTrendCanvas", buildTrendData(records, mRange.start, mRange.end), {
      color: (bodyStyles.getPropertyValue('--primary-text').trim()
        || bodyStyles.getPropertyValue('--primary').trim()),
      rangeLabel: t("month"),
    });
  });
}

// ==================== 今日喝水计数编辑器 ====================
const drinkEditOverlay = document.getElementById("drinkEditOverlay");
const drinkCounterNum  = document.getElementById("drinkCounterNum");
const drinkCounterMinus = document.getElementById("drinkCounterMinus");
const drinkCounterPlus  = document.getElementById("drinkCounterPlus");
const drinkEditConfirm  = document.getElementById("drinkEditConfirm");
const drinkEditCancel   = document.getElementById("drinkEditCancel");

let drinkCounterTarget = 0;
let drinkCounterOriginal = 0;

function openDrinkCounter() {
  chrome.storage.local.get(["drinkRecords"], (data) => {
    const records = data.drinkRecords || {};
    const today = getToday();
    const current = records[today] ? records[today].length : 0;
    drinkCounterOriginal = current;
    drinkCounterTarget = current;
    drinkCounterNum.textContent = current;
    drinkEditOverlay.classList.add("show");
  });
}

function closeDrinkCounter() {
  drinkEditOverlay.classList.remove("show");
}

function updateDrinkCounterDisplay() {
  drinkCounterNum.textContent = drinkCounterTarget;
  drinkCounterMinus.disabled = drinkCounterTarget <= 0;
}

drinkCounterMinus.addEventListener("click", () => {
  if (drinkCounterTarget > 0) {
    drinkCounterTarget--;
    updateDrinkCounterDisplay();
  }
});

drinkCounterPlus.addEventListener("click", () => {
  drinkCounterTarget++;
  updateDrinkCounterDisplay();
});

drinkEditConfirm.addEventListener("click", () => {
  const diff = drinkCounterTarget - drinkCounterOriginal;
  if (diff === 0) {
    closeDrinkCounter();
    return;
  }

  const today = getToday();
  chrome.storage.local.get(["drinkRecords"], (data) => {
    const records = data.drinkRecords || {};
    if (!records[today]) records[today] = [];

    if (diff > 0) {
      // 增加：追加 diff 条记录（时间为当前时间）
      const time = new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
      for (let i = 0; i < diff; i++) {
        records[today].push({ time, timestamp: Date.now() + i }); // +i 避免时间戳完全相同
      }
    } else {
      // 减少：从尾部删除
      records[today].splice(drinkCounterTarget);
      if (records[today].length === 0) {
        delete records[today];
      }
    }

    persistRecords("drinkRecords", records, () => {
      updateDrinkStats();
      updateBadge();
      renderDrinkCalendar();
      showToast(diff > 0 ? t('toastDrinkAdded', { n: diff }) : t('toastDrinkRemoved', { n: Math.abs(diff) }),
        { action: t("undoLast"), onAction: undoLast, duration: 3000 });
      closeDrinkCounter();
    });
  });
});

drinkEditCancel.addEventListener("click", closeDrinkCounter);

// 点击遮罩关闭
drinkEditOverlay.addEventListener("click", (e) => {
  if (e.target === drinkEditOverlay) closeDrinkCounter();
});

// ==================== 喝 - 喝水日历 ====================
let drinkCalYear = new Date().getFullYear();
let drinkCalMonth = new Date().getMonth();
let drinkTooltipTimeout = null;

const drinkCalendarDays = document.getElementById("drinkCalendarDays");
const drinkCalendarTitle = document.getElementById("drinkCalendarTitle");

function getDrinkLevel(count) {
  if (count === 0) return 0;
  if (count <= 3) return 1;
  if (count <= 6) return 2;
  if (count <= 10) return 3;
  return 4;
}

function getDrinkColor(count) {
  const lv = getDrinkLevel(count);
  const theme = document.body.dataset.theme;
  // lemon：奶薄荷绿阶（避免高饱和黄刺眼）
  if (theme === "lemon") {
    const s1 = "var(--secondary)", s2 = "var(--secondary2)";
    if (lv === 0) return `color-mix(in srgb, ${s1} 10%, transparent)`;
    if (lv === 1) return `color-mix(in srgb, ${s1} 35%, transparent)`;
    if (lv === 2) return `color-mix(in srgb, ${s1} 60%, transparent)`;
    if (lv === 3) return `color-mix(in srgb, ${s1} 85%, transparent)`;
    return `linear-gradient(135deg, ${s1}, ${s2})`;
  }
  // jellylilac：紫→粉渐变
  if (theme === "jellylilac") {
    if (lv === 0) return "color-mix(in srgb, #7868DC 8%, transparent)";
    if (lv === 1) return "color-mix(in srgb, #7868DC 25%, transparent)";
    if (lv === 2) return "color-mix(in srgb, #7868DC 50%, transparent)";
    if (lv === 3) return "color-mix(in srgb, #7868DC 75%, transparent)";
    return "linear-gradient(135deg, #FDB7EA, #7868DC)";
  }
  // starlilac：靛蓝→淡粉渐变
  if (theme === "starlilac") {
    if (lv === 0) return "color-mix(in srgb, #4A50E0 8%, transparent)";
    if (lv === 1) return "color-mix(in srgb, #4A50E0 25%, transparent)";
    if (lv === 2) return "color-mix(in srgb, #4A50E0 50%, transparent)";
    if (lv === 3) return "color-mix(in srgb, #4A50E0 75%, transparent)";
    return "linear-gradient(135deg, #FFDBFD, #4A50E0)";
  }
  // 其他主题（含 dark）一律跟随主色 --primary / --primary2。
  // 自定义主题会给出 --lv0~--lv4（按亮度目标生成、保证档位可分），
  // 预设主题不定义这些变量 → 回退到原来的透明阶梯，观感与以前完全一致。
  if (lv === 0) return "var(--lv0, color-mix(in srgb, var(--primary) 8%, transparent))";
  if (lv === 1) return "var(--lv1, color-mix(in srgb, var(--primary) 25%, transparent))";
  if (lv === 2) return "var(--lv2, color-mix(in srgb, var(--primary) 50%, transparent))";
  if (lv === 3) return "var(--lv3, color-mix(in srgb, var(--primary) 75%, transparent))";
  return "var(--lv4, linear-gradient(135deg, var(--primary), var(--primary2)))";
}

function renderDrinkCalendar() {
  const firstDay = new Date(drinkCalYear, drinkCalMonth, 1);
  const lastDay = new Date(drinkCalYear, drinkCalMonth + 1, 0);
  const startWeekday = safeGetDay(drinkCalYear, drinkCalMonth, 1);
  const daysInMonth = lastDay.getDate();
  // 同步清空 + 渲染空格子 + 日期 cell（不依赖 storage）
  drinkCalendarDays.innerHTML = "";
  for (let i = 0; i < startWeekday; i++) {
    const emptyCell = document.createElement("div");
    emptyCell.className = "day-cell empty";
    drinkCalendarDays.appendChild(emptyCell);
  }
  const today = getToday();
  for (let day = 1; day <= daysInMonth; day++) {
    const cell = document.createElement("div");
    const dateStr = `${drinkCalYear}-${String(drinkCalMonth + 1).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
    cell.textContent = day;
    cell.className = "day-cell";
    cell.dataset.date = dateStr;
    if (dateStr === today) cell.classList.add("today");
    drinkCalendarDays.appendChild(cell);
  }
  drinkCalendarTitle.textContent = t("yearMonth", { y: drinkCalYear, m: drinkCalMonth + 1 });

  // 异步补 background + tooltip
  chrome.storage.local.get(["drinkRecords"], (data) => {
    const records = data.drinkRecords || {};
    // 自定义主题会定义 --lv1 色阶（深色主题里 lv1 起就是浅色块），文字色要跟着换
    const hasCustomLv = !!getComputedStyle(document.documentElement).getPropertyValue("--lv1").trim();
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${drinkCalYear}-${String(drinkCalMonth + 1).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
      const cell = drinkCalendarDays.querySelector(`.day-cell[data-date="${dateStr}"]`);
      if (!cell) continue;
      const dayRecords = records[dateStr] || [];
      const count = dayRecords.length;

      // 颜色深浅反映饮水量
      const bg = getDrinkColor(count);
      cell.style.background = bg;
      if (count > 0) {
        cell.style.fontWeight = "600";
        // 预设主题：≥6 杯白字（原规则）；自定义主题：lv1 起色块已离开卡片底色，
        // 浅档（lv1/lv2）与深档（lv3/lv4）分别用生成器算好的字色
        const lv = getDrinkLevel(count);
        cell.style.color = hasCustomLv
          ? (lv >= 4
              ? "var(--lv-text-max, #fff)"
              : lv >= 3
                ? "var(--lv-text-strong, #fff)"
                : "var(--lv-text, var(--text))")
          : (count >= 6 ? "#fff" : "var(--text)");
      }

      cell.addEventListener("mouseenter", (e) => showDrinkTooltip(e, dateStr, dayRecords));
      cell.addEventListener("mouseleave", hideDrinkTooltip);
      cell.addEventListener("click", () => showDrinkEditModal(dateStr, dayRecords));
    }
  });
}

function showDrinkTooltip(e, dateStr, dayRecords) {
  clearTimeout(drinkTooltipTimeout);
  drinkTooltipTimeout = setTimeout(() => {
    document.getElementById("tooltipDate").textContent = formatDateDisplay(dateStr);
    const countEl = document.getElementById("tooltipCount");
    countEl.textContent = '💧 ' + dayRecords.length + t('times');
    countEl.className = "tooltip-poop-count drink-count";
    
    // 切换tooltip主题色为蓝色
    const headerEl = document.querySelector(".tooltip-header");
    if (headerEl) {
      headerEl.style.borderBottomColor = "rgba(11,107,255,0.2)";
    }
    
    if (dayRecords.length > 0) {
      document.getElementById("tooltipRecords").innerHTML = dayRecords.map((rec, i) => `
        <div class="tooltip-record">
          <div class="tooltip-record-time">${isTimeShown("drink") ? t('drinkRecord', { num: currentLang === 'zh' ? toChineseNum(i + 1) : (i + 1), time: rec.time }) : recordLabelWithoutTime("drink", { num: currentLang === 'zh' ? toChineseNum(i + 1) : (i + 1) })}</div>
        </div>
      `).join("");
    } else {
      document.getElementById("tooltipRecords").innerHTML = '<div class="tooltip-empty">' + t('noDrinkRecord') + '</div>';
    }
    
    positionTooltip(e);
    activeTooltipDate = dateStr;
    activeTooltipType = "drink";
    document.getElementById("tooltip").classList.remove("tip-todo");
    document.getElementById("tooltip").classList.add("show");
  }, 100);
}

function hideDrinkTooltip(e) {
  clearTimeout(drinkTooltipTimeout);
  if (e && tooltipEl.contains(e.relatedTarget)) return;
  tooltipHideTimeout = setTimeout(() => {
    document.getElementById("tooltip").classList.remove("show");
  }, 200);
}

function showDrinkEditModal(dateStr, dayRecords) {
  const editModal = document.getElementById("editModal");
  const editModalBody = document.getElementById("editModalBody");
  const editModalTitle = document.getElementById("editModalTitle");
  const isToday = dateStr === getToday();
  editModalTitle.textContent = formatDateDisplay(dateStr) + " " + t("drinkTitle");
  editModalBody.innerHTML = `
    <div class="edit-records-list">
      ${dayRecords.length === 0
        ? `<div class="edit-empty">${isToday ? t("noDrinkRecordToday") : t("noDrinkRecord")}</div>`
        : dayRecords.map((rec, i) => `
          <div class="edit-record-item">
            <span class="edit-record-time">💧${isTimeShown("drink") ? " " + rec.time : ""}</span>
            <span class="edit-record-note">${rec.remark ? escapeHtml(rec.remark) : ""}</span>
            <button class="edit-record-delete" data-drink-idx="${i}">✕</button>
          </div>
        `).join("")}
    </div>
    <div class="edit-add-new-section" style="margin-top:10px;padding:14px;">
      <div class="edit-add-title">
        ${t('appendRecord')}
      </div>
      ${isTimeShown("drink") ? `<div class="edit-input-row" style="display:flex;align-items:center;gap:8px;">
        <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap;">
          <input type="radio" name="drinkAppendTimeMode" value="default" checked /> ${t('defaultTime')}
        </label>
        <input type="time" class="edit-input" id="drinkAppendTime" value="${new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" })}" style="width:110px;font-size:12px;padding:6px 8px;" />
      </div>` : ""}
      <div class="edit-input-row" style="margin-top:8px;">
        <input class="edit-input" type="text" id="drinkAppendRemark" placeholder="${t('drinkRemarkPlaceholder')}" maxlength="50" style="font-size:11px;" />
      </div>
      <button class="edit-save-btn" id="drinkAppendBtn" style="background:var(--primary);font-size:12px;padding:6px 12px;margin-top:6px;">${t('addOneDrink')}</button>
    </div>
  `;
  editModal.classList.add("show");
  requestAnimationFrame(() => { if (window.updateCustomScrollbar) window.updateCustomScrollbar(); });

  // 删除单条
  editModalBody.querySelectorAll("[data-drink-idx]").forEach(btn => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.drinkIdx);
      chrome.storage.local.get(["drinkRecords"], (data) => {
        const records = data.drinkRecords || {};
        if (records[dateStr] && records[dateStr][idx]) {
          records[dateStr].splice(idx, 1);
          if (records[dateStr].length === 0) delete records[dateStr];
          persistRecords('drinkRecords', records, () => {
            showToast("🗑 " + t('toastDeleteSuccess'), undoToastOpts());
            renderDrinkCalendar();
            updateDrinkUI();
            chrome.storage.local.get(["drinkRecords"], (d) => {
              showDrinkEditModal(dateStr, d.drinkRecords[dateStr] || []);
            });
          });
        }
      });
    });
  });

  // 追加一次喝水
  const appendBtn = document.getElementById("drinkAppendBtn");
  if (appendBtn) {
    appendBtn.addEventListener("click", () => {
      const remark = document.getElementById("drinkAppendRemark").value.trim();
      const timeVal = document.getElementById("drinkAppendTime")?.value || "";
      const recordTime = timeVal ? (() => { const [h, m] = timeVal.split(":"); return `${h.padStart(2,"0")}:${m.padStart(2,"0")}`; })() : new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
      chrome.storage.local.get(["drinkRecords"], (data) => {
        const records = data.drinkRecords || {};
        if (!records[dateStr]) records[dateStr] = [];
        records[dateStr].push({ time: recordTime, remark, timestamp: Date.now(), isBackfill: !isToday });
        persistRecords('drinkRecords', records, () => {
          showToast(isToday ? "💧 " + t('checkinSuccess') : "💧 " + t('makeUpCheckinSuccess'), undoToastOpts());
          renderDrinkCalendar();
          updateDrinkUI();
          chrome.storage.local.get(["drinkRecords"], (d) => {
            showDrinkEditModal(dateStr, d.drinkRecords[dateStr] || []);
          });
        });
      });
    });
  }
}

document.getElementById("drinkPrevMonth").addEventListener("click", () => {
  drinkCalMonth--;
  if (drinkCalMonth < 0) { drinkCalMonth = 11; drinkCalYear--; }
  renderDrinkCalendar();
});

document.getElementById("drinkNextMonth").addEventListener("click", () => {
  drinkCalMonth++;
  if (drinkCalMonth > 11) { drinkCalMonth = 0; drinkCalYear++; }
  renderDrinkCalendar();
});

timerToggle.addEventListener("change", () => {
  if (timerToggle.checked) {
    const startTime = Date.now();
    chrome.storage.local.set({ timerRunning: true, alarmStartTime: startTime }, () => {
      chrome.runtime.sendMessage({ type: "SET_ALARM", minutes: intervalMinutes }, () => {
        applyRunningUI(true);
        hintEl.textContent = getIntervalText(intervalMinutes);
        render(intervalMinutes * 60);
        startDisplayTicker(startTime);
      });
    });
    showToast(t("toastTimerOn"));
  } else {
    chrome.runtime.sendMessage({ type: "CANCEL_ALARM" });
    chrome.storage.local.set({ timerRunning: false });
    applyRunningUI(false);
    showToast(t("toastTimerOff"));
  }
});

notifToggle.addEventListener("change", async () => {
  if (notifToggle.checked) {
    // Chrome Extension 不需要请求权限，直接开启
    if (!chrome.notifications) {
      showToast(t("toastNotifApiUnavailable"));
      applyNotifUI(false);
      return;
    }
    // 验证通知功能可用
    chrome.notifications.create("perm-test-" + Date.now(), {
      type: "basic",
      iconUrl: "icon128.png",
      title: t('notifTitle'),
      message: t('toastNotifOn')
    }, () => {
      if (chrome.runtime.lastError) {
        applyNotifUI(false);
        showToast(t("toastNotifUnavailable", { msg: chrome.runtime.lastError.message }));
      } else {
        chrome.storage.local.set({ notifEnabled: true });
        applyNotifUI(true);
        showToast(t("toastNotifOn"));
      }
    });
  } else {
    chrome.storage.local.set({ notifEnabled: false });
    applyNotifUI(false);
    showToast(t("toastNotifOff"));
  }
});



// 角标色由下方 THEME_PRESETS 自动派生（see THEME_BADGE_COLOR after THEME_PRESETS definition）

function updateBadge() {
  chrome.storage.local.get(
    ["drinkRecords","poopRecords","peeRecords","mealRecords","selectedTheme","badgeEnabled","badgeContentType","customThemes"],
    function(data){
      if (chrome.runtime.lastError) {
        console.error("[popup] 读取角标配置失败:", chrome.runtime.lastError.message);
        return;
      }
      var enabled = data.badgeEnabled !== false;
      if (!enabled) {
        chrome.action.setIcon({ path: { "16": "icon16.png", "48": "icon48.png", "128": "icon128.png" } });
        chrome.action.setBadgeText({ text: "" });
        return;
      }
      var badgeType = data.badgeContentType || "drink_today";
      var parts = badgeType.split("_");
      var recordType = parts[0];
      var timeRange = parts[1];
      var theme = data.selectedTheme || "default";
      // 用 storage 刚读到的 customThemes 解析，避免内存副本过期导致角标色错误
      var themeColor = themeBadgeColor(theme, data.customThemes);
      chrome.action.setIcon({ path: { "16": "icon16.png", "48": "icon48.png", "128": "icon128.png" } });

      var records = {};
      if (recordType === "drink") records = data.drinkRecords || {};
      else if (recordType === "poop") records = data.poopRecords || {};
      else if (recordType === "pee") records = data.peeRecords || {};
      else if (recordType === "meal") records = data.mealRecords || {};

      var count = 0;
      if (timeRange === "today") {
        var today = getToday();
        count = (records[today] || []).length;
      } else if (timeRange === "week") {
        var range = getWeekRange();
        var cur = new Date(range.start);
        var now = new Date();
        while (cur <= now) {
          count += (records[formatDate(cur)] || []).length;
          cur.setDate(cur.getDate() + 1);
        }
      } else if (timeRange === "month") {
        var range = getMonthRange();
        var cur = new Date(range.start);
        var now = new Date();
        while (cur <= now) {
          count += (records[formatDate(cur)] || []).length;
          cur.setDate(cur.getDate() + 1);
        }
      }

      var txt = count > 99 ? "99+" : String(count);
      // 与 background.js 保持同一规则：自定义主题可单独指定文字色，否则浅色角标用深色字，绿色主题特殊处理
      var badgeTextColor =
        theme === "greenplum" ? "#450C3F" : themeBadgeTextColor(theme, data.customThemes);
      chrome.action.setBadgeText({ text: txt });
      chrome.action.setBadgeBackgroundColor({ color: themeColor });
      if (chrome.action.setBadgeTextColor) {
        chrome.action.setBadgeTextColor({ color: badgeTextColor });
      }
      // 缓存当前主题角标色，供后台 SW 冷启动/浏览器重启后立即恢复
      // 必须带 theme，SW 只在 theme 一致时才信任这个缓存
      chrome.storage.local.set({ badgeColorCache: { theme: theme, color: themeColor } });
    }
  );
}

drinkBtn.addEventListener("click", () => {
  const startTime = Date.now();
  const today = getToday();
  const time = new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
  
  chrome.storage.local.get(["drinkRecords"], (data) => {
    const records = data.drinkRecords || {};
    if (!records[today]) records[today] = [];
    records[today].push({ time, timestamp: Date.now() });
    persistRecords("drinkRecords", records, () => {
      updateDrinkStats();
      updateBadge();
    });
  });
  
  chrome.storage.local.set({ alarmStartTime: startTime }, () => {
    chrome.runtime.sendMessage({ type: "SET_ALARM", minutes: intervalMinutes }, () => {
      hintEl.textContent = getIntervalText(intervalMinutes);
      render(intervalMinutes * 60);
      startDisplayTicker(startTime);
    });
  });
  showToast(t("toastDrinkResetTimer"));
});

resetBtn.addEventListener("click", () => {
  const startTime = Date.now();
  chrome.storage.local.set({ alarmStartTime: startTime }, () => {
    chrome.runtime.sendMessage({ type: "SET_ALARM", minutes: intervalMinutes }, () => {
      render(intervalMinutes * 60);
      startDisplayTicker(startTime);
    });
  });
  showToast(t("toastTimerReset"));
});

intervalSelect.addEventListener("change", (e) => {
  const v = String(e.target.value);
  if (v === "custom") {
    showCustomRow(true);
    syncCustomInputsFromMinutes(customMinutes || intervalMinutes);
    return;
  }
  showCustomRow(false);
  intervalMinutes = Number(v);
  chrome.storage.local.set({ intervalMinutes });
  if (isRunning) {
    const startTime = Date.now();
    chrome.storage.local.set({ alarmStartTime: startTime }, () => {
      chrome.runtime.sendMessage({ type: "SET_ALARM", minutes: intervalMinutes }, () => {
        hintEl.textContent = getIntervalText(intervalMinutes);
        render(intervalMinutes * 60);
        startDisplayTicker(startTime);
      });
    });
    showToast(t("toastIntervalUpdated"));
  }
});

customApplyBtn.addEventListener("click", () => {
  const m = minutesFromCustomInput();
  if (!m) {
    showToast(t("toastInvalidTime"));
    return;
  }
  customMinutes = m;
  intervalMinutes = m;
  chrome.storage.local.set({ customMinutes, intervalMinutes });
  if (isRunning) {
    const startTime = Date.now();
    chrome.storage.local.set({ alarmStartTime: startTime }, () => {
      chrome.runtime.sendMessage({ type: "SET_ALARM", minutes: intervalMinutes }, () => {
        hintEl.textContent = getIntervalText(intervalMinutes);
        render(intervalMinutes * 60);
        startDisplayTicker(startTime);
      });
    });
  } else {
    hintEl.textContent = getIntervalText(intervalMinutes);
    render(intervalMinutes * 60);
  }
  showToast(t("toastCustomIntervalApplied"));
});

// ==================== 拉/撒 - 排便/排尿打卡 ====================

// 排便模块
let poopYear = new Date().getFullYear();
let poopMonth = new Date().getMonth();
let poopStatsMode = "week";
let poopTooltipTimeout = null;

const poopCalendarTitle = document.getElementById("poopCalendarTitle");
const poopCalendarDays = document.getElementById("poopCalendarDays");
const poopRemarkInput = document.getElementById("poopRemarkInput");
const poopCheckinBtn = document.getElementById("poopCheckinBtn");
const poopTodaySection = document.getElementById("poopTodaySection");
const poopRecordsHeader = document.getElementById("poopRecordsHeader");
const poopRecordsList = document.getElementById("poopRecordsList");
const poopToggleBtn = document.getElementById("poopToggleBtn");
const poopTodayCount = document.getElementById("poopTodayCount");
const bristolMainSelector = document.getElementById("bristolMainSelector");
const bristolMainLabel = document.getElementById("bristolMainLabel");
const bristolMainDesc = document.getElementById("bristolMainDesc");
const poopAmountBtns = document.getElementById("poopAmountBtns");

// 主界面布里斯托分类选择
let selectedBristolType = 0; // 0表示未选择
let selectedPoopAmount = 0;  // 0=未选, 1=少, 2=中, 3=多
let selectedPoopColor = 0;   // 0=未选, 1~7 对应颜色

function renderBristolMainSelector() {
  const types = t("bristolTypes") || [];
  const descs = t("bristolDescs") || [];
  if (!bristolMainSelector) return;

  bristolMainLabel.textContent = t("bristolMainLabel");
  bristolMainSelector.innerHTML = types.map((label, i) => {
    const isActive = selectedBristolType === (i + 1);
    return `<button class="bristol-main-btn ${isActive ? 'active' : ''}" data-type="${i+1}" data-tooltip="${label} (${descs[i] || ''})">${i+1}</button>`;
  }).join("");

  bristolMainSelector.querySelectorAll(".bristol-main-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const type = parseInt(btn.dataset.type);
      if (selectedBristolType === type) {
        selectedBristolType = 0;
        btn.classList.remove("active");
      } else {
        selectedBristolType = type;
        bristolMainSelector.querySelectorAll(".bristol-main-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
      }
      updateBristolMainDesc();
    });
  });

  updateBristolMainDesc();
}

function updateBristolMainDesc() {
  if (!bristolMainDesc) return;
  if (selectedBristolType === 0) {
    bristolMainDesc.textContent = t("bristolMainDesc");
    return;
  }
  const types = t("bristolTypes") || [];
  const descs = t("bristolDescs") || [];
  bristolMainDesc.textContent = `${types[selectedBristolType-1] || ''} (${descs[selectedBristolType-1] || ''})`;
}

function clearBristolSelection() {
  selectedBristolType = 0;
  bristolMainSelector?.querySelectorAll(".bristol-main-btn").forEach(b => b.classList.remove("active"));
  updateBristolMainDesc();
}

function renderPoopAmountSelector() {
  const amounts = t("poopAmounts") || [];
  if (!poopAmountBtns) return;
  poopAmountBtns.innerHTML = amounts.map((label, i) =>
    `<button class="poop-amount-btn" data-amount="${i+1}">${label}</button>`
  ).join("");

  poopAmountBtns.querySelectorAll(".poop-amount-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const amount = parseInt(btn.dataset.amount);
      if (selectedPoopAmount === amount) {
        selectedPoopAmount = 0;
        btn.classList.remove("active");
      } else {
        selectedPoopAmount = amount;
        poopAmountBtns.querySelectorAll(".poop-amount-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
      }
    });
  });
}

function clearPoopAmount() {
  selectedPoopAmount = 0;
  poopAmountBtns?.querySelectorAll(".poop-amount-btn").forEach(b => b.classList.remove("active"));
}

// ==================== 大便颜色选择器 ====================
function renderPoopColorSelector() {
  const colors = t("poopColors") || [];
  const container = document.getElementById("poopColorBtns");
  if (!container) return;
  container.innerHTML = colors.map((label, i) =>
    `<button class="poop-color-btn" data-color="${i+1}" data-tooltip="${label}" style="background:${POOP_COLOR_MAP[i] || '#eee'};"></button>`
  ).join("");

  container.querySelectorAll(".poop-color-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const color = parseInt(btn.dataset.color);
      if (selectedPoopColor === color) {
        selectedPoopColor = 0;
        btn.classList.remove("active");
      } else {
        selectedPoopColor = color;
        container.querySelectorAll(".poop-color-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
      }
    });
  });
}

function clearPoopColor() {
  selectedPoopColor = 0;
  const container = document.getElementById("poopColorBtns");
  container?.querySelectorAll(".poop-color-btn").forEach(b => b.classList.remove("active"));
}

const poopWeekBtn = document.getElementById("poopWeekBtn");
const poopMonthBtn = document.getElementById("poopMonthBtn");
const poopStatsCount = document.getElementById("poopStatsCount");
const poopStatsLabel = document.getElementById("poopStatsLabel");

let poopIsExpanded = true;

function renderPoopCalendar() {
  const firstDay = new Date(poopYear, poopMonth, 1);
  const lastDay = new Date(poopYear, poopMonth + 1, 0);
  const startWeekday = safeGetDay(poopYear, poopMonth, 1);
  // 同步清空 + 渲染空格子 + 日期 cell（不依赖 storage）
  poopCalendarDays.innerHTML = "";
  for (let i = 0; i < startWeekday; i++) {
    const emptyCell = document.createElement("div");
    emptyCell.className = "day-cell empty";
    poopCalendarDays.appendChild(emptyCell);
  }
  const today = getToday();
  const daysInMonth = lastDay.getDate();
  for (let day = 1; day <= daysInMonth; day++) {
    const cell = document.createElement("div");
    const dateStr = `${poopYear}-${String(poopMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    cell.textContent = day;
    cell.className = "day-cell";
    cell.dataset.date = dateStr;
    if (dateStr === today) cell.classList.add("today");
    poopCalendarDays.appendChild(cell);
  }
  poopCalendarTitle.textContent = t("yearMonth", { y: poopYear, m: poopMonth + 1 });

  // 异步补 records 样式 + tooltip/click
  chrome.storage.local.get(["poopRecords"], (data) => {
    const records = data.poopRecords || {};
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${poopYear}-${String(poopMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const cell = poopCalendarDays.querySelector(`.day-cell[data-date="${dateStr}"]`);
      if (!cell) continue;
      if (records[dateStr]) {
        cell.classList.add("has-poop");
        // Bristol 上色规则：用【第一条选了 Bristol 的记录】的颜色 ——
        // 同一天多条时第 1 条没选就顺延到第 2 条；两个都选了取第 1 条的；全都没选则不上色。
        // （以前只看 records[0]，所以「第 1 条没选、第 2 条选了」的日子整格不上色）
        const dayRecords = Array.isArray(records[dateStr]) ? records[dateStr] : [];
        const bristolRec = dayRecords.find((r) => r && r.bristolType);
        if (bristolRec) {
          cell.classList.add("bristol-" + bristolRec.bristolType);
        }
      }
      cell.addEventListener("mouseenter", (e) => showPoopTooltip(e, dateStr));
      cell.addEventListener("mouseleave", hidePoopTooltip);
      cell.addEventListener("click", () => {
        hidePoopTooltip();
        showPoopEditModal(dateStr, records[dateStr] || []);
      });
    }
  });
}

// 记录摘要（Bristol / 排便量 / 颜色）——渲染与就地刷新共用，避免两处文案不一致
function poopBristolLabel(rec) {
  if (!rec || !rec.bristolType) return "";
  const types = t("bristolTypes") || [];
  return `${types[rec.bristolType - 1] || ""}(${t("bristolPrefix") || "Bristol "}${rec.bristolType})`;
}

function poopSummaryHtml(rec) {
  const amounts = t("poopAmounts") || [];
  const colors = t("poopColors") || [];
  const label = poopBristolLabel(rec);
  const dotBg = rec.color ? (POOP_COLOR_MAP[rec.color - 1] || "#eee") : "rgba(0,0,0,0.08)";
  return `${label ? `<div style="margin-bottom:3px;">🎯 Bristol: ${label}</div>` : ""}
    <div style="margin-bottom:3px;">💩 ${t("poopAmountLabel")}: ${rec.amount ? amounts[rec.amount - 1] || "" : t("noRemark")}</div>
    <div>🟤 ${t("poopColorLabel")}: <span class="poop-color-dot" style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${dotBg};vertical-align:middle;"></span> ${rec.color ? colors[rec.color - 1] || "" : t("poopColorNotSelected")}</div>`;
}

// 就地刷新单条记录的摘要与主文案：不重渲染整个弹窗，用户正在编辑的备注/追加表单不会被清空
function refreshPoopRecordView(idx, rec) {
  const summary = document.getElementById("poopSummary" + idx);
  const content = document.getElementById("poopContent" + idx);
  if (summary) summary.innerHTML = poopSummaryHtml(rec);
  if (content) {
    const label = poopBristolLabel(rec);
    content.textContent = rec.remark ? rec.remark : (label ? `💩 ${label}` : t("noRemark"));
  }
}

function showPoopEditModal(dateStr, dayRecords) {
  const isToday = dateStr === getToday();
  const isFuture = dateStr > getToday();
  showEditModal("💩 " + formatDateDisplay(dateStr) + " " + t("poopEditTitleSuffix"), dateStr, "poop");

  // 如果没有记录，显示添加表单（补打卡）
  if (!dayRecords || dayRecords.length === 0) {
    // 未来日期不能补打卡
    if (isFuture) {
      editModalBody.innerHTML = `<div class="edit-empty" style="text-align:center;padding:24px 0;">${t('futureDateNotAllowed')}</div>`;
      return;
    }

    const now = new Date();
    const defaultTimeStr = `${String(now.getHours()).padStart(2,"0")}:${String(now.getMinutes()).padStart(2,"0")}`;

    editModalBody.innerHTML = `
      <div class="edit-empty" style="margin-bottom: 12px;">${t('noPoopRecord')}</div>
      <div class="edit-add-new-section" style="margin-top:0;">
        <div class="edit-add-title">${t('makeUpCheckin')}</div>
        ${isTimeShown("poop") ? `<div class="edit-input-row" style="display:flex;align-items:center;gap:8px;">
          <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap;">
            <input type="radio" name="poopTimeMode" value="default" checked /> ${t('defaultTime')}
          </label>
          <span id="poopDefaultTimeDisplay" style="font-size:12px;color:#999;font-weight:500;">${defaultTimeStr}</span>
        </div>
        <div class="edit-input-row" id="poopCustomTimeRow" style="display:none;">
          <input type="time" class="edit-input" id="poopCustomTime" value="${defaultTimeStr}" />
        </div>
        <div class="edit-input-row">
          <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="radio" name="poopTimeMode" value="custom" /> ${t('customTime')}
          </label>
        </div>` : ""}
        <div class="bristol-selector-add" style="margin-top:8px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <span style="font-size:10px;color:var(--muted);white-space:nowrap;">${t('bristolTypeLabel')}</span>
          ${(t("bristolTypes") || []).map((label, i) => `<button class="bristol-btn" data-type="${i+1}" data-tooltip="${label}(${(t("bristolDescs") || [])[i] || ''})">${i+1}</button>`).join("")}
        </div>
        <div class="poop-amount-selector" style="margin-top:8px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <span style="font-size:10px;color:var(--muted);white-space:nowrap;">${t('poopAmountLabel')}</span>
          ${(t("poopAmounts") || []).map((label, i) => `<button class="poop-amount-btn-sm" data-amount="${i+1}" id="poopAddAmount${i+1}">${label}</button>`).join("")}
        </div>
        <div class="poop-color-selector" style="margin-top:8px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <span style="font-size:10px;color:var(--muted);white-space:nowrap;">${t('poopColorLabel')}</span>
          ${(t("poopColors") || []).map((label, i) => `<button class="poop-color-btn-sm" data-color="${i+1}" id="poopAddColor${i+1}" data-tooltip="${label}" style="background:${POOP_COLOR_MAP[i] || '#eee'};"></button>`).join("")}
        </div>
        <div class="edit-input-row" style="margin-top:8px;">
          <input class="edit-input" type="text" id="poopAddRemark" placeholder="${t('remarkPlaceholder')}" />
        </div>
        <button class="edit-save-btn" id="poopAddBtn" style="background: var(--secondary);margin-top:10px;">${t('makeUpCheckinBtn')}</button>
      </div>
    `;
    
    // 切换时间模式
    document.querySelectorAll('input[name="poopTimeMode"]').forEach(r => {
      r.addEventListener("change", () => {
        const isCustom = r.value === "custom";
        document.getElementById("poopCustomTimeRow").style.display = isCustom ? "flex" : "none";
      });
    });
    
    // 补打卡表单排便量按钮事件
    document.querySelectorAll('.poop-amount-selector .poop-amount-btn-sm').forEach(btn => {
      btn.addEventListener('click', () => {
        const amount = parseInt(btn.dataset.amount);
        const isActive = btn.classList.contains('active');
        document.querySelectorAll('.poop-amount-selector .poop-amount-btn-sm').forEach(b => b.classList.remove('active'));
        if (!isActive) btn.classList.add('active');
      });
    });

    // 补打卡表单大便颜色按钮事件
    editModalBody.querySelectorAll('.poop-color-selector .poop-color-btn-sm').forEach(btn => {
      btn.addEventListener('click', () => {
        const color = parseInt(btn.dataset.color);
        const isActive = btn.classList.contains('active');
        editModalBody.querySelectorAll('.poop-color-selector .poop-color-btn-sm').forEach(b => b.classList.remove('active'));
        if (!isActive) btn.classList.add('active');
      });
    });

    // 补打卡表单 Bristol 按钮事件
    editModalBody.querySelectorAll('.bristol-selector-add .bristol-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const type = parseInt(btn.dataset.type);
        const isActive = btn.classList.contains('active');
        editModalBody.querySelectorAll('.bristol-selector-add .bristol-btn').forEach(b => b.classList.remove('active'));
        if (!isActive) btn.classList.add('active');
      });
    });
  
    document.getElementById("poopAddBtn").addEventListener("click", () => {
      const remark = document.getElementById("poopAddRemark").value.trim();
      
      let recordTime;
      const timeMode = document.querySelector('input[name="poopTimeMode"]:checked')?.value;
      if (timeMode === "custom") {
        const customVal = document.getElementById("poopCustomTime").value;
        if (customVal) {
          const [h, m] = customVal.split(":");
          recordTime = `${h.padStart(2,"0")}:${m.padStart(2,"0")}`;
        } else {
          recordTime = new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
        }
      } else {
        recordTime = isToday ? new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" }) : t("makeUpCheckin");
      }
      
      // 读取补打卡表单中的排便量
      let addAmount = 0;
      document.querySelectorAll('#poopAddAmount1, #poopAddAmount2, #poopAddAmount3').forEach(btn => {
        if (btn.classList.contains('active')) addAmount = parseInt(btn.dataset.amount);
      });
      // 读取补打卡表单中的大便颜色
      let addColor = 0;
      document.querySelectorAll('[id^="poopAddColor"]').forEach(btn => {
        if (btn.classList.contains('active')) addColor = parseInt(btn.dataset.color);
      });
      // 读取补打卡表单中的 Bristol 类型
      let addBristol = 0;
      editModalBody.querySelectorAll('.bristol-selector-add .bristol-btn').forEach(btn => {
        if (btn.classList.contains('active')) addBristol = parseInt(btn.dataset.type);
      });

      chrome.storage.local.get(["poopRecords"], (data) => {
        const records = data.poopRecords || {};
        if (!records[dateStr]) records[dateStr] = [];
        const newRec = { time: recordTime, remark, timestamp: Date.now(), isBackfill: !isToday };
        if (addAmount > 0) newRec.amount = addAmount;
        if (addColor > 0) newRec.color = addColor;
        if (addBristol > 0) newRec.bristolType = addBristol;
        records[dateStr].push(newRec);
        persistRecords('poopRecords', records, () => {
          showToast(isToday ? "💩 " + t('checkinSuccess') : "💩 " + t('makeUpCheckinSuccess'), undoToastOpts());
          renderPoopCalendar();
          updatePoopTodayStatus();
          updatePoopStats();
          chrome.storage.local.get(["poopRecords"], (d) => {
            showPoopEditModal(dateStr, d.poopRecords[dateStr] || []);
          });
        });
      });
    });
    return;
  }
  
  // 解析记录时间
  function parseRecordTimePoop(timeStr) {
    if (!timeStr || timeStr === t("makeUpCheckin")) return "";
    const match = timeStr.match(/(\d{1,2}):(\d{2})/);
    if (match) return `${match[1].padStart(2,"0")}:${match[2]}`;
    return "";
  }

  const bristolTypes = t("bristolTypes") || [];
  const bristolDescs = t("bristolDescs") || [];

  const poopAmounts = t("poopAmounts") || [];
  const poopColors = t("poopColors") || [];

  editModalBody.innerHTML = dayRecords.map((rec, idx) => {
    const parsedTime = parseRecordTimePoop(rec.time);
    const bristolBtns = bristolTypes.map((label, i) => {
      const isActive = rec.bristolType === (i + 1);
      return `<button class="bristol-btn ${isActive ? 'active' : ''}" data-idx="${idx}" data-type="${i+1}" data-tooltip="${label}(${bristolDescs[i] || ''})">${i+1}</button>`;
    }).join("");
    const bristolLabel = rec.bristolType ? `${bristolTypes[rec.bristolType-1] || ''}(${t('bristolPrefix') || 'Bristol '}${rec.bristolType})` : "";
    const amountBtns = poopAmounts.map((label, i) => {
      const isActive = rec.amount === (i + 1);
      return `<button class="poop-amount-btn-sm ${isActive ? 'active' : ''}" data-idx="${idx}" data-amount="${i+1}">${label}</button>`;
    }).join("");

    return `
    <div class="edit-record-item" data-index="${idx}">
      <div class="edit-record-header">
        <span class="edit-record-time">${isTimeShown("poop") ? t('poopRecord', { num: idx + 1, time: rec.time }) : recordLabelWithoutTime("poop", { num: idx + 1 })}</span>
        <div class="edit-record-actions">
          <button class="edit-btn-edit" data-action="edit-poop" data-index="${idx}">${t('edit')}</button>
          <button class="edit-btn-delete" data-action="delete-poop" data-index="${idx}">${t('delete')}</button>
        </div>
      </div>
      <div class="edit-record-content" id="poopContent${idx}" style="font-size:15px;font-weight:600;color:var(--text);margin-bottom:8px;">
        ${rec.remark ? rec.remark : (bristolLabel ? `💩 ${bristolLabel}` : t('noRemark'))}
      </div>
      <div id="poopSummary${idx}" style="font-size:11px;color:var(--muted);background:rgba(0,0,0,0.03);border-radius:6px;padding:8px 10px;margin-bottom:8px;">
        ${poopSummaryHtml(rec)}
      </div>
      <div style="font-size:10px;color:var(--muted);white-space:nowrap;margin-top:4px;">${t('bristolTypeLabel')}</div>
      <div class="bristol-selector" data-record-idx="${idx}" style="margin-top:4px;">${bristolBtns}</div>
      <div class="poop-amount-selector" data-record-idx="${idx}" style="margin-top:6px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <span style="font-size:10px;color:var(--muted);white-space:nowrap;">${t('poopAmountLabel')}</span>
        ${amountBtns}
      </div>
      <div class="poop-color-label" style="font-size:10px;color:var(--muted);white-space:nowrap;margin-top:6px;">${t('poopColorLabel')}</div>
      <div class="poop-color-picker expanded" data-idx="${idx}" style="margin-top:4px;">
        ${poopColors.map((label, i) => `<button class="poop-color-btn-sm ${rec.color === (i+1) ? 'active' : ''}" data-idx="${idx}" data-color="${i+1}" data-tooltip="${label}" style="background:${POOP_COLOR_MAP[i] || '#eee'};"></button>`).join("")}
      </div>
      ${isTimeShown("poop") ? `<div class="edit-input-row" id="poopEditFormTime${idx}" style="display:none;align-items:center;margin-top:8px;">
        <input type="time" class="edit-input" id="poopEditTime${idx}" value="${parsedTime}" placeholder="HH:mm" style="width:auto;flex:none;" />
        <span style="font-size:11px;color:#999;white-space:nowrap;margin-left:12px;">${t('modifyRecordTime')}</span>
      </div>` : ""}
      <div class="edit-input-row" id="poopEditForm${idx}" style="display:none;">
        <input class="edit-input" type="text" id="poopEditContent${idx}" value="${rec.remark || ""}" placeholder="${t('editRemarkPlaceholder')}" />
        <div style="display:flex;gap:8px;margin-top:6px;">
          <button class="edit-save-btn" data-action="cancel-poop" data-index="${idx}" style="flex:1;background:rgba(127,127,127,0.18);color:var(--text);box-shadow:none;">${t('cancel')}</button>
          <button class="edit-save-btn" data-action="save-poop" data-index="${idx}" style="flex:2;">${t('saveEdit')}</button>
        </div>
      </div>
    </div>
  `;
  }).join("") + `
    <!-- 追加新记录区域 -->
    <div class="edit-add-new-section" style="margin-top:10px;padding:14px;">
      <div class="edit-add-title">
        ${t('appendRecord')}
      </div>
      <!-- 时间一行 -->
      ${isTimeShown("poop") ? `<div class="edit-input-row" style="display:flex;align-items:center;gap:8px;">
        <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap;">
          <input type="radio" name="poopAppendTimeMode" value="default" checked /> ${t('defaultTime')}
        </label>
        <input type="time" class="edit-input" id="poopAppendTime" value="${new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" })}" style="width:110px;font-size:12px;padding:6px 8px;" />
      </div>` : ""}
      <!-- Bristol 选择 -->
      <div style="font-size:10px;color:var(--muted);white-space:nowrap;margin-top:6px;">${t('bristolTypeLabel')}</div>
      <div class="bristol-selector-add" style="margin-top:4px;display:flex;gap:4px;flex-wrap:wrap;">
        ${bristolTypes.map((label, i) => `<button class="bristol-btn" data-type="${i+1}" data-tooltip="${label}(${bristolDescs[i] || ''})">${i+1}</button>`).join('')}
      </div>
      <!-- 排便量 -->
      <div class="poop-amount-selector-add" style="margin-top:6px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <span style="font-size:10px;color:var(--muted);white-space:nowrap;">${t('poopAmountLabel')}</span>
        ${poopAmounts.map((label, i) => `<button class="poop-amount-btn-sm" data-amount="${i+1}" id="poopAppendAmount${i+1}">${label}</button>`).join('')}
      </div>
      <!-- 颜色 -->
      <div class="poop-color-label" style="font-size:10px;color:var(--muted);white-space:nowrap;margin-top:6px;">${t('poopColorLabel')}</div>
      <div class="poop-color-picker-add" style="margin-top:4px;display:flex;gap:6px;flex-wrap:wrap;">
        ${poopColors.map((label, i) => `<button class="poop-color-btn-sm" data-color="${i+1}" data-tooltip="${label}" style="background:${POOP_COLOR_MAP[i] || '#eee'};"></button>`).join('')}
      </div>
      <div class="edit-input-row" style="margin-top:8px;">
        <input class="edit-input" type="text" id="poopAppendRemark" placeholder="${t('remarkPlaceholder')}" maxlength="50" style="font-size:11px;" />
      </div>
      <button class="edit-save-btn" id="poopAppendBtn" style="background:var(--poop);font-size:12px;padding:6px 12px;margin-top:6px;">${t('appendRecordBtn')}</button>
    </div>
  `;

  // 追加记录按钮事件
  (function bindPoopAppend() {
    const appendBtn = document.getElementById("poopAppendBtn");
    if (!appendBtn) return;
    // 三组选择器各自独立作用域：以前用全局 querySelectorAll 互相清空选中态，
    // 还给按钮加行内 border 覆盖 CSS，导致点选没有反馈
    const bristolBtns = editModalBody.querySelectorAll(".bristol-selector-add .bristol-btn");
    const amountBtns = editModalBody.querySelectorAll(".poop-amount-selector-add .poop-amount-btn-sm");
    const colorBtns = editModalBody.querySelectorAll(".poop-color-picker-add .poop-color-btn-sm");
    const bindToggle = (btns) => {
      btns.forEach(btn => {
        btn.addEventListener("click", () => {
          const wasActive = btn.classList.contains("active");
          btns.forEach(b => b.classList.remove("active"));
          if (!wasActive) btn.classList.add("active");
        });
      });
    };
    bindToggle(bristolBtns);
    bindToggle(amountBtns);
    bindToggle(colorBtns);
    appendBtn.addEventListener("click", () => {
      let addBristol = 0;
      bristolBtns.forEach(btn => { if (btn.classList.contains("active")) addBristol = parseInt(btn.dataset.type); });
      let addAmount = 0;
      amountBtns.forEach(btn => { if (btn.classList.contains("active")) addAmount = parseInt(btn.dataset.amount); });
      let addColor = 0;
      colorBtns.forEach(btn => { if (btn.classList.contains("active")) addColor = parseInt(btn.dataset.color); });
      const remark = document.getElementById("poopAppendRemark").value.trim();
      const timeVal = document.getElementById("poopAppendTime")?.value || "";
      const recordTime = timeVal ? (() => { const [h, m] = timeVal.split(":"); return `${h.padStart(2,"0")}:${m.padStart(2,"0")}`; })() : new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
      chrome.storage.local.get(["poopRecords"], (data) => {
        const records = data.poopRecords || {};
        if (!records[dateStr]) records[dateStr] = [];
        const newRec = { time: recordTime, remark, timestamp: Date.now(), isBackfill: !isToday };
        if (addAmount > 0) newRec.amount = addAmount;
        if (addColor > 0) newRec.color = addColor;
        if (addBristol > 0) newRec.bristolType = addBristol;
        records[dateStr].push(newRec);
        persistRecords('poopRecords', records, () => {
          showToast(isToday ? "💩 " + t('checkinSuccess') : "💩 " + t('makeUpCheckinSuccess'), undoToastOpts());
          renderPoopCalendar();
          updatePoopTodayStatus();
          updatePoopStats();
          chrome.storage.local.get(["poopRecords"], (d) => {
            showPoopEditModal(dateStr, d.poopRecords[dateStr] || []);
          });
        });
      });
    });
  })();

  // 单条记录内的选择器（Bristol / 排便量 / 颜色）：就地保存 + 就地刷新摘要。
  // 以前每次都整弹窗重渲染，会把用户正在填写的备注或「追加记录」表单清空。
  function togglePoopRecordField(btn, field, value, container) {
    const idx = Number(btn.dataset.idx);
    const wasActive = btn.classList.contains("active");
    if (container) container.querySelectorAll("button").forEach(b => b.classList.remove("active"));
    if (!wasActive) btn.classList.add("active");
    chrome.storage.local.get(["poopRecords"], (data) => {
      const records = data.poopRecords || {};
      const rec = records[currentEditDate] && records[currentEditDate][idx];
      if (!rec) return;
      rec[field] = (rec[field] === value) ? null : value;
      persistRecords('poopRecords', records, () => {
        renderPoopCalendar();
        updatePoopTodayStatus();
        updatePoopStats();
        refreshPoopRecordView(idx, rec);
      });
    });
  }

  // Bristol 按钮点击事件（仅限单条记录的选择器，追加区块另有一套绑定）
  editModalBody.querySelectorAll(".bristol-selector .bristol-btn[data-idx]").forEach(btn => {
    btn.addEventListener("click", () => {
      togglePoopRecordField(btn, "bristolType", Number(btn.dataset.type), btn.closest(".bristol-selector"));
    });
  });

  // 排便量按钮点击事件（仅限单条记录的操作区）
  editModalBody.querySelectorAll(".poop-amount-selector[data-record-idx] .poop-amount-btn-sm").forEach(btn => {
    btn.addEventListener("click", () => {
      togglePoopRecordField(btn, "amount", Number(btn.dataset.amount), btn.closest(".poop-amount-selector"));
    });
  });

  // 大便颜色按钮点击事件（仅限单条记录的颜色面板）
  editModalBody.querySelectorAll(".poop-color-picker .poop-color-btn-sm").forEach(btn => {
    btn.addEventListener("click", () => {
      togglePoopRecordField(btn, "color", Number(btn.dataset.color), btn.closest(".poop-color-picker"));
    });
  });
}

function openPoopEditForm(idx) {
  document.getElementById("poopEditForm" + idx).style.display = "block";
  document.getElementById("poopContent" + idx).style.display = "none";
}

function savePoopRecord(idx) {
  const newRemark = document.getElementById("poopEditContent" + idx).value.trim();
  
  chrome.storage.local.get(["poopRecords"], (data) => {
    const records = data.poopRecords || {};
    if (records[currentEditDate] && records[currentEditDate][idx]) {
      records[currentEditDate][idx].remark = newRemark;
      persistRecords('poopRecords', records, () => {
        showToast(t("toastEditSuccess"), undoToastOpts());
        renderPoopCalendar();
        updatePoopTodayStatus();
        updatePoopStats();
        chrome.storage.local.get(["poopRecords"], (d) => {
          if (d.poopRecords && d.poopRecords[currentEditDate]) {
            showPoopEditModal(currentEditDate, d.poopRecords[currentEditDate]);
          }
        });
      });
    }
  });
}

function deletePoopRecord(idx, dateStr) {
  showConfirm(t("confirmDeleteRecord"), () => {
    const targetDate = dateStr || currentEditDate;
    const isModal = !dateStr;

    _deleteRecordFromStorage("poopRecords", targetDate, idx, (records, targetDate, isEmpty) => {
      // Toast is already shown by the helper function
      renderPoopCalendar();
      updatePoopTodayStatus();
      updatePoopStats();
      if (isModal) {
        if (isEmpty) {
          hideEditModal();
        } else {
          showPoopEditModal(targetDate, records[targetDate]);
        }
      }
    });
  });
}

function showPoopTooltip(e, dateStr) {
  clearTimeout(poopTooltipTimeout);
  poopTooltipTimeout = setTimeout(() => {
    chrome.storage.local.get(["poopRecords"], (data) => {
      const records = data.poopRecords || {};
      const dayRecords = records[dateStr] || [];
      const bristolTypes = t("bristolTypes") || [];
      document.getElementById("tooltipDate").textContent = formatDateDisplay(dateStr);
      const countEl = document.getElementById("tooltipCount");
      countEl.textContent = '💩 ' + dayRecords.length + t('times');
      countEl.classList.remove("pee-count");

      if (dayRecords.length > 0) {
        const poopAmounts = t("poopAmounts") || [];
        document.getElementById("tooltipRecords").innerHTML = dayRecords.map((rec, i) => {
          let bristolInfo = "";
          if (rec.bristolType) {
            const bt = bristolTypes[rec.bristolType - 1] || "";
            bristolInfo = `Bristol ${rec.bristolType}: ${bt}`;
          }
          const amountHtml = rec.amount ? `💩 ${t('poopAmountLabel')}: ${poopAmounts[rec.amount - 1] || ""}` : "";
          let colorHtml = "";
          if (rec.color) {
            const colorHex = POOP_COLOR_MAP[rec.color - 1] || '#eee';
            const poopColors = t("poopColors") || [];
            const colorLabel = poopColors[rec.color - 1] || "";
            colorHtml = `<span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${colorHex};vertical-align:middle;margin-right:4px;" data-tooltip="${colorLabel}"></span>${colorLabel}`;
          }
          const remarkHtml = rec.remark ? rec.remark : '';
          const lines = [];
          if (bristolInfo) lines.push(`🎯 ${bristolInfo}`);
          if (amountHtml) lines.push(amountHtml);
          if (colorHtml) lines.push(`🟤 ${t('poopColorLabel')}: ${colorHtml}`);
          lines.push(`📝 ${remarkHtml || t('noRemark')}`);
          return `
            <div class="tooltip-record">
              <div class="tooltip-record-time">${isTimeShown("poop") ? t('poopRecord', { num: i + 1, time: rec.time }) : recordLabelWithoutTime("poop", { num: i + 1 })}</div>
              <div class="tooltip-record-detail">
                ${lines.map(l => `<div>${l}</div>`).join("")}
              </div>
            </div>
          `;
        }).join("");
      } else {
        document.getElementById("tooltipRecords").innerHTML = '<div class="tooltip-empty">' + t('tooltipEmptyRecord') + '</div>';
      }

      positionTooltip(e);
      activeTooltipDate = dateStr;
      activeTooltipType = "poop";
      document.getElementById("tooltip").classList.remove("tip-todo");
      document.getElementById("tooltip").classList.add("show");
    });
  }, 100);
}

function hidePoopTooltip(e) {
  clearTimeout(poopTooltipTimeout);
  if (e && tooltipEl.contains(e.relatedTarget)) return;
  tooltipHideTimeout = setTimeout(() => {
    document.getElementById("tooltip").classList.remove("show");
  }, 200);
}

// === tooltip 自身 hover 保持显示 + 点击编辑 ===
let tooltipHideTimeout = null;
let activeTooltipDate = null;   // 当前tooltip对应的日期
let activeTooltipType = null;   // "eat" | "drink" | "poop" | "pee"
const tooltipEl = document.getElementById("tooltip");

tooltipEl.addEventListener("mouseenter", () => {
  clearTimeout(tooltipHideTimeout);
  clearTimeout(eatTooltipTimeout);
  clearTimeout(drinkTooltipTimeout);
  clearTimeout(poopTooltipTimeout);
});
tooltipEl.addEventListener("mouseleave", () => {
  tooltipHideTimeout = setTimeout(() => {
    tooltipEl.classList.remove("show");
  }, 200);
});
// 点击 tooltip 进入编辑
tooltipEl.addEventListener("click", () => {
  if (!activeTooltipDate || !activeTooltipType) return;
  tooltipEl.classList.remove("show");
  const dateStr = activeTooltipDate;
  if (activeTooltipType === "todo") return; // 待办卡片点击只关闭，不进编辑
  if (activeTooltipType === "eat") {
    chrome.storage.local.get(["mealRecords"], (data) => {
      showEatEditModal(dateStr, data.mealRecords?.[dateStr] || []);
    });
  } else if (activeTooltipType === "poop") {
    chrome.storage.local.get(["poopRecords"], (data) => {
      showPoopEditModal(dateStr, data.poopRecords?.[dateStr] || []);
    });
  } else if (activeTooltipType === "pee") {
    chrome.storage.local.get(["peeRecords"], (data) => {
      showPeeEditModal(dateStr, data.peeRecords?.[dateStr] || []);
    });
  }
});

function positionTooltip(e) {
  const rect = e.target.getBoundingClientRect();
  const tip = document.getElementById("tooltip");
  // 量出实际高度（卡片还没显示时临时显示一次，量完立即隐藏）
  let tipH = 200;
  if (tip) {
    const wasShown = tip.classList.contains("show");
    if (!wasShown) tip.style.visibility = "hidden";
    tip.classList.add("show");
    tipH = tip.offsetHeight || tipH;
    if (!wasShown) {
      tip.classList.remove("show");
      tip.style.visibility = "";
    }
  }
  let left = rect.right + 10;
  let top = rect.top - 10;
  if (left + 260 > window.innerWidth) left = rect.left - 270;
  if (left < 10) left = 10;
  // 卡片整体落在弹窗内，超出时上移
  if (top + tipH > window.innerHeight - 8) top = window.innerHeight - tipH - 8;
  if (top < 8) top = 8;
  if (tip) {
    tip.style.left = left + "px";
    tip.style.top = top + "px";
  }
}

poopToggleBtn.addEventListener("click", () => {
  poopIsExpanded = !poopIsExpanded;
  poopToggleBtn.classList.toggle("collapsed", !poopIsExpanded);
  poopRecordsList.classList.toggle("collapsed", !poopIsExpanded);
});

poopRecordsHeader.addEventListener("click", (e) => {
  if (e.target === poopToggleBtn) return;
  poopIsExpanded = !poopIsExpanded;
  poopToggleBtn.classList.toggle("collapsed", !poopIsExpanded);
  poopRecordsList.classList.toggle("collapsed", !poopIsExpanded);
});

poopCheckinBtn.addEventListener("click", () => {
  const today = getToday();
  const time = new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
  const remark = poopRemarkInput.value.trim();

  chrome.storage.local.get(["poopRecords"], (data) => {
    const records = data.poopRecords || {};
    if (!records[today]) records[today] = [];
    const record = { time, remark, timestamp: Date.now() };
    if (selectedBristolType > 0) {
      record.bristolType = selectedBristolType;
    }
    if (selectedPoopAmount > 0) {
      record.amount = selectedPoopAmount;
    }
    if (selectedPoopColor > 0) {
      record.color = selectedPoopColor;
    }
    records[today].push(record);
    persistRecords('poopRecords', records, () => {
      poopRemarkInput.value = "";
      clearBristolSelection();
      clearPoopAmount();
      clearPoopColor();
      renderPoopCalendar();
      updatePoopTodayStatus();
      updatePoopStats();
      showToast(t("toastPoopRecorded"), undoToastOpts());
    });
  });
});

// 拉屎页面：自动同步当天的饮食备注
function syncMealRemarkToPoop() {
  const today = getToday();
  chrome.storage.local.get(["mealRecords"], (data) => {
    const mealRecords = data.mealRecords || {};
    const todayMeals = mealRecords[today] || [];
    
    if (todayMeals.length > 0) {
      // 收集所有饮食备注和评价
      const remarks = todayMeals
        .filter(m => m.remark)
        .map(m => m.remark);
      const ratings = todayMeals
        .filter(m => m.rating)
        .map(m => `${m.rating}/5 ${getRatingText(m.rating)}`);
      
      let syncText = "";
      if (remarks.length > 0) {
        syncText += t('mealRemarkLabel') + ': ' + remarks.join("; ");
      }
      if (ratings.length > 0) {
        syncText += (syncText ? " | " : "") + `${t('rateLabelShort')}: ${ratings.join(", ")}`;
      }
      
      if (syncText && poopRemarkInput) {
        // 如果备注框为空，自动填充；否则追加
        if (!poopRemarkInput.value.trim()) {
          poopRemarkInput.value = syncText;
          showToast(t("toastRemarkSynced"));
        }
      }
    }
  });
}

function updatePoopTodayStatus() {
  const today = getToday();
  chrome.storage.local.get(["poopRecords"], (data) => {
    const records = data.poopRecords || {};
    const todayRecord = records[today];
    const poopColors = t("poopColors") || [];
    if (todayRecord && todayRecord.length > 0) {
      poopTodaySection.style.display = "block";
      poopTodayCount.textContent = todayRecord.length;
      poopRecordsList.innerHTML = todayRecord.map((rec, idx) => `
        <div class="record-item" data-index="${idx}">
          ${isTimeShown("poop") ? `<span class="record-time">${rec.time}</span>` : ""}
          <span class="record-remark">${rec.remark || t('noRemark')}</span>
          ${rec.color ? `<span class="record-color-dot" style="background:${POOP_COLOR_MAP[rec.color - 1] || '#eee'};" data-tooltip="${poopColors[rec.color - 1] || ""}"></span>` : ""}
          <div class="record-actions">
            <button class="record-action-btn edit-poop-record" data-index="${idx}" data-tooltip="editTitle">✏️</button>
            <button class="record-action-btn delete-poop-record" data-index="${idx}" data-tooltip="deleteTitle">🗑️</button>
          </div>
        </div>
      `).join("");

    } else {
      poopTodaySection.style.display = "none";
    }
  });
}

function updatePoopStats() {
  chrome.storage.local.get(["poopRecords"], (data) => {
    const records = data.poopRecords || {};
    let count = 0;
    let idealCount = 0;
    let hardCount = 0;
    let softCount = 0;
    let totalWithBristol = 0;
    const today = getToday();

    if (poopStatsMode === "week") {
      const range = getWeekRange();
      const cur = new Date(range.start);
      const end = new Date(range.end);
      while (cur <= end) {
        const dateStr = formatDate(cur);
        const dayRecords = records[dateStr] || [];
        count += dayRecords.length;
        dayRecords.forEach(rec => {
          if (rec.bristolType) {
            totalWithBristol++;
            if (rec.bristolType >= 3 && rec.bristolType <= 4) {
              idealCount++;
            } else if (rec.bristolType <= 2) {
              hardCount++;
            } else {
              softCount++;
            }
          }
        });
        cur.setDate(cur.getDate() + 1);
      }
      poopStatsLabel.textContent = t('weekTotal');
    } else {
      const range = getMonthRange();
      const cur = new Date(range.start);
      const end = new Date(range.end);
      while (cur <= end) {
        const dateStr = formatDate(cur);
        const dayRecords = records[dateStr] || [];
        count += dayRecords.length;
        dayRecords.forEach(rec => {
          if (rec.bristolType) {
            totalWithBristol++;
            if (rec.bristolType >= 3 && rec.bristolType <= 4) {
              idealCount++;
            } else if (rec.bristolType <= 2) {
              hardCount++;
            } else {
              softCount++;
            }
          }
        });
        cur.setDate(cur.getDate() + 1);
      }
      poopStatsLabel.textContent = t('monthTotal');
    }
    poopStatsCount.textContent = count;

    // 显示详细统计
    const detailEl = document.getElementById("poopStatsDetail");
    if (detailEl) {
      let html = "";
      if (totalWithBristol > 0) {
        html += `<span class="stats-detail-item">${t('idealCount', { n: idealCount }).replace(/\d+/, '<span class="detail-val">$&</span>')}</span>`;
        html += `<span class="stats-detail-item">${t('hardCount', { n: hardCount }).replace(/\d+/, '<span class="detail-val">$&</span>')}</span>`;
        html += `<span class="stats-detail-item">${t('softCount', { n: softCount }).replace(/\d+/, '<span class="detail-val">$&</span>')}</span>`;
      }
      // 连续理想天数（最多回溯 365 天，防止空数据时无限循环）
      let streak = 0;
      const d = new Date(today);
      const maxLookback = 365;
      for (let i = 0; i < maxLookback; i++) {
        const ds = formatDate(d);
        const dayRecords = records[ds] || [];
        const hasIdeal = dayRecords.some(rec => rec.bristolType && rec.bristolType >= 3 && rec.bristolType <= 4);
        const hasAny = dayRecords.length > 0;
        if (hasIdeal) {
          streak++;
          d.setDate(d.getDate() - 1);
        } else if (!hasAny) {
          d.setDate(d.getDate() - 1);
          continue;
        } else {
          break;
        }
      }
      if (streak > 0) {
        html += `<span class="stats-detail-item">${t('consecutiveIdeal', { n: streak }).replace(/\d+/, '<span class="detail-val">$&</span>')}</span>`;
      }
      detailEl.innerHTML = html;
    }
  });
}

poopWeekBtn.addEventListener("click", () => {
  poopStatsMode = "week";
  poopWeekBtn.classList.add("active");
  poopMonthBtn.classList.remove("active");
  updatePoopStats();
});

poopMonthBtn.addEventListener("click", () => {
  poopStatsMode = "month";
  poopMonthBtn.classList.add("active");
  poopWeekBtn.classList.remove("active");
  updatePoopStats();
});

document.getElementById("poopPrevMonth").addEventListener("click", () => {
  poopMonth--;
  if (poopMonth < 0) { poopMonth = 11; poopYear--; }
  renderPoopCalendar();
});

document.getElementById("poopNextMonth").addEventListener("click", () => {
  poopMonth++;
  if (poopMonth > 11) { poopMonth = 0; poopYear++; }
  renderPoopCalendar();
});

// 排尿模块
let peeYear = new Date().getFullYear();
let peeMonth = new Date().getMonth();
let peeStatsMode = "week";
let peeTooltipTimeout = null;

const peeCalendarTitle = document.getElementById("peeCalendarTitle");
const peeCalendarDays = document.getElementById("peeCalendarDays");
const peeRemarkInput = document.getElementById("peeRemarkInput");
const peeCheckinBtn = document.getElementById("peeCheckinBtn");
const peeTodaySection = document.getElementById("peeTodaySection");
const peeRecordsHeader = document.getElementById("peeRecordsHeader");
const peeRecordsList = document.getElementById("peeRecordsList");
const peeToggleBtn = document.getElementById("peeToggleBtn");
const peeTodayCount = document.getElementById("peeTodayCount");
const peeWeekBtn = document.getElementById("peeWeekBtn");
const peeMonthBtn = document.getElementById("peeMonthBtn");
const peeStatsCount = document.getElementById("peeStatsCount");
const peeStatsLabel = document.getElementById("peeStatsLabel");

let peeIsExpanded = true;

function renderPeeCalendar() {
  const firstDay = new Date(peeYear, peeMonth, 1);
  const lastDay = new Date(peeYear, peeMonth + 1, 0);
  const startWeekday = safeGetDay(peeYear, peeMonth, 1);
  // 同步清空 + 渲染空格子 + 日期 cell（不依赖 storage）
  peeCalendarDays.innerHTML = "";
  for (let i = 0; i < startWeekday; i++) {
    const emptyCell = document.createElement("div");
    emptyCell.className = "day-cell empty";
    peeCalendarDays.appendChild(emptyCell);
  }
  const today = getToday();
  const daysInMonth = lastDay.getDate();
  for (let day = 1; day <= daysInMonth; day++) {
    const cell = document.createElement("div");
    const dateStr = `${peeYear}-${String(peeMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    cell.textContent = day;
    cell.className = "day-cell";
    cell.dataset.date = dateStr;
    if (dateStr === today) cell.classList.add("today");
    peeCalendarDays.appendChild(cell);
  }
  peeCalendarTitle.textContent = t("yearMonth", { y: peeYear, m: peeMonth + 1 });

  // 异步补 records 样式 + tooltip/click
  chrome.storage.local.get(["peeRecords"], (data) => {
    const records = data.peeRecords || {};
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${peeYear}-${String(peeMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const cell = peeCalendarDays.querySelector(`.day-cell[data-date="${dateStr}"]`);
      if (!cell) continue;
      if (records[dateStr]) cell.classList.add("has-pee");
      cell.addEventListener("mouseenter", (e) => showPeeTooltip(e, dateStr));
      cell.addEventListener("mouseleave", hidePeeTooltip);
      cell.addEventListener("click", () => {
        hidePeeTooltip();
        showPeeEditModal(dateStr, records[dateStr] || []);
      });
    }
  });
}

function showPeeEditModal(dateStr, dayRecords) {
  const isToday = dateStr === getToday();
  showEditModal("💧 " + formatDateDisplay(dateStr) + " " + t("peeEditTitleSuffix"), dateStr, "pee");
  
  // 如果没有记录，显示添加表单（补打卡）
  if (!dayRecords || dayRecords.length === 0) {
    const now = new Date();
    const defaultTimeStr = `${String(now.getHours()).padStart(2,"0")}:${String(now.getMinutes()).padStart(2,"0")}`;
    
    // 渲染颜色选择器（补打卡表单）
    const peeColors = t("peeColors") || [];
    const colorBtns = peeColors.map((label, i) =>
      `<button class="pee-color-btn-sm" data-color="${i+1}" data-tooltip="${label}" style="background:${PEE_COLOR_MAP[i] || '#eee'};"></button>`
    ).join("");
    // 渲染尿量选择器（补打卡表单）
    const peeAmounts = t("peeAmounts") || [];
    const amountBtns = peeAmounts.map((label, i) =>
      `<button class="pee-amount-btn-sm" data-amount="${i+1}" id="peeAddAmount${i+1}">${label}</button>`
    ).join("");

    editModalBody.innerHTML = `
      <div class="edit-empty" style="margin-bottom: 12px;">${t('noPeeRecord')}</div>
      <div class="edit-add-new-section" style="margin-top:0;">
        <div class="edit-add-title">${t('makeUpCheckin')}</div>
        ${isTimeShown("pee") ? `<div class="edit-input-row" style="display:flex;align-items:center;gap:8px;">
          <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap;">
            <input type="radio" name="peeTimeMode" value="default" checked /> ${t('defaultTime')}
          </label>
          <span id="peeDefaultTimeDisplay" style="font-size:12px;color:#999;font-weight:500;">${defaultTimeStr}</span>
        </div>
        <div class="edit-input-row" id="peeCustomTimeRow" style="display:none;">
          <input type="time" class="edit-input" id="peeCustomTime" value="${defaultTimeStr}" />
        </div>
        <div class="edit-input-row">
          <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="radio" name="peeTimeMode" value="custom" /> ${t('customTime')}
          </label>
        </div>` : ""}
        <div class="edit-input-row">
          <input class="edit-input" type="text" id="peeAddRemark" placeholder="${t('remarkPlaceholder')}" />
        </div>
        <div class="edit-input-row" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span style="font-size:11px;color:var(--muted);">${t('peeAmountLabel')}:</span>
          ${amountBtns}
        </div>
        <div class="edit-input-row" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span style="font-size:11px;color:var(--muted);">${t('peeColorLabel')}:</span>
          ${colorBtns}
          <span id="peeAddColorLabel" style="font-size:11px;color:var(--pee);font-weight:600;"></span>
        </div>
        <button class="edit-save-btn" id="peeAddBtn" style="background: var(--pee);">${t('makeUpCheckinBtn')}</button>
      </div>
    `;
    
    // 切换时间模式
    document.querySelectorAll('input[name="peeTimeMode"]').forEach(r => {
      r.addEventListener("change", () => {
        document.getElementById("peeCustomTimeRow").style.display = r.value === "custom" ? "flex" : "none";
      });
    });

    // 补打卡表单：颜色按钮（与拉屎模块同一实现：只切 class，选中样式交给 CSS）
    const backfillColorBtns = editModalBody.querySelectorAll(".pee-color-btn-sm");
    backfillColorBtns.forEach(btn => {
      btn.addEventListener("click", () => {
        const wasActive = btn.classList.contains("active");
        backfillColorBtns.forEach(b => b.classList.remove("active"));
        if (!wasActive) btn.classList.add("active");
        const labelEl = document.getElementById("peeAddColorLabel");
        if (labelEl) labelEl.textContent = wasActive ? "" : (btn.dataset.tooltip || "");
      });
    });

    // 补打卡表单：尿量按钮点击事件
    const backfillAmountBtns = editModalBody.querySelectorAll(".pee-amount-btn-sm");
    backfillAmountBtns.forEach(btn => {
      btn.addEventListener("click", () => {
        const wasActive = btn.classList.contains("active");
        backfillAmountBtns.forEach(b => b.classList.remove("active"));
        if (!wasActive) btn.classList.add("active");
      });
    });
    
    document.getElementById("peeAddBtn").addEventListener("click", () => {
      const remark = document.getElementById("peeAddRemark").value.trim();
      
      let recordTime;
      const timeMode = document.querySelector('input[name="peeTimeMode"]:checked')?.value;
      if (timeMode === "custom") {
        const customVal = document.getElementById("peeCustomTime").value;
        if (customVal) {
          const [h, m] = customVal.split(":");
          recordTime = `${h.padStart(2,"0")}:${m.padStart(2,"0")}`;
        } else {
          recordTime = new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
        }
      } else {
        recordTime = isToday ? new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" }) : t("makeUpCheckin");
      }
      
      // 从表单读取尿量与颜色（与拉屎模块一致：以选中态为准，未选则不写入字段）
      let addPeeAmount = 0;
      backfillAmountBtns.forEach(btn => { if (btn.classList.contains("active")) addPeeAmount = parseInt(btn.dataset.amount); });
      let addPeeColor = 0;
      backfillColorBtns.forEach(btn => { if (btn.classList.contains("active")) addPeeColor = parseInt(btn.dataset.color); });

      chrome.storage.local.get(["peeRecords"], (data) => {
        const records = data.peeRecords || {};
        if (!records[dateStr]) records[dateStr] = [];
        const newRec = { time: recordTime, remark, timestamp: Date.now(), isBackfill: !isToday };
        if (addPeeAmount > 0) newRec.amount = addPeeAmount;
        if (addPeeColor > 0) newRec.color = addPeeColor;
        records[dateStr].push(newRec);
        persistRecords('peeRecords', records, () => {
          showToast(isToday ? "💧 " + t('checkinSuccess') : "💧 " + t('makeUpCheckinSuccess'), undoToastOpts());
          renderPeeCalendar();
          updatePeeTodayStatus();
          updatePeeStats();
          chrome.storage.local.get(["peeRecords"], (d) => {
            showPeeEditModal(dateStr, d.peeRecords[dateStr] || []);
          });
        });
      });
    });
    return;
  }
  
  // 解析记录时间
  function parseRecordTimePee(timeStr) {
    if (!timeStr || timeStr === t("makeUpCheckin")) return "";
    const match = timeStr.match(/(\d{1,2}):(\d{2})/);
    if (match) return `${match[1].padStart(2,"0")}:${match[2]}`;
    return "";
  }

  const peeAmounts = t("peeAmounts") || [];
  const peeColors = t("peeColors") || [];
  editModalBody.innerHTML = dayRecords.map((rec, idx) => {
    const parsedTime = parseRecordTimePee(rec.time);

    // 尿量按钮
    const amountBtns = peeAmounts.map((label, i) => {
      const isActive = rec.amount === (i + 1);
      return `<button class="pee-amount-btn-sm ${isActive ? 'active' : ''}" data-idx="${idx}" data-amount="${i+1}">${label}</button>`;
    }).join("");
    const amountLabel = rec.amount ? peeAmounts[rec.amount - 1] || "" : "";

    // 颜色按钮
    const colorBtns = peeColors.map((label, i) => {
      const colorNum = i + 1;
      const isActive = rec.color === colorNum;
      const bgColor = PEE_COLOR_MAP[i] || '#eee';
      return `<button class="pee-color-btn-sm ${isActive ? 'active' : ''}" data-idx="${idx}" data-color="${colorNum}" data-tooltip="${label}" style="background:${bgColor};"></button>`;
    }).join("");
    const colorLabel = rec.color ? peeColors[rec.color - 1] || "" : "";

    return `
    <div class="edit-record-item" data-index="${idx}">
      <div class="edit-record-header">
        <span class="edit-record-time">${isTimeShown("pee") ? t('peeRecord', { num: idx + 1, time: rec.time }) : recordLabelWithoutTime("pee", { num: idx + 1 })}</span>
        <div class="edit-record-actions">
          <button class="edit-btn-edit" data-action="edit-pee" data-index="${idx}">${t('edit')}</button>
          <button class="edit-btn-delete" data-action="delete-pee" data-index="${idx}">${t('delete')}</button>
        </div>
      </div>
      <div class="edit-record-content" id="peeContent${idx}">${rec.remark || t('noRemark')}</div>
      <div class="pee-amount-selector" data-record-idx="${idx}" style="margin-top:10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span style="font-size:10px;color:var(--muted);white-space:nowrap;">${t('peeAmountLabel')}</span>
        ${amountBtns}
      </div>
      <div class="pee-color-selector" data-record-idx="${idx}" style="margin-top:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span style="font-size:10px;color:var(--muted);white-space:nowrap;">${t('peeColorLabel')}</span>
        ${colorBtns}
      </div>
      ${isTimeShown("pee") ? `<div class="edit-input-row" id="peeEditFormTime${idx}" style="display:none;align-items:center;">
        <input type="time" class="edit-input" id="peeEditTime${idx}" value="${parsedTime}" placeholder="HH:mm" style="width:auto;flex:none;" />
        <span style="font-size:11px;color:#999;white-space:nowrap;margin-left:12px;">${t('modifyRecordTime')}</span>
      </div>` : ""}
      <div class="edit-input-row" id="peeEditForm${idx}" style="display:none;">
        <input class="edit-input" type="text" id="peeEditContent${idx}" value="${rec.remark || ""}" placeholder="${t('editRemarkPlaceholder')}" />
        <div style="display:flex;gap:8px;margin-top:6px;">
          <button class="edit-save-btn" data-action="cancel-pee" data-index="${idx}" style="flex:1;background:rgba(127,127,127,0.18);color:var(--text);box-shadow:none;">${t('cancel')}</button>
          <button class="edit-save-btn" data-action="save-pee" data-index="${idx}" style="flex:2;">${t('saveEdit')}</button>
        </div>
      </div>
    </div>
  `;
  }).join("") + `
    <!-- 追加新记录区域 -->
    <div class="edit-add-new-section" style="margin-top:10px;padding:14px;">
      <div class="edit-add-title">
        ${t('appendRecord')}
      </div>
      ${isTimeShown("pee") ? `<div class="edit-input-row" style="display:flex;align-items:center;gap:8px;">
        <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap;">
          <input type="radio" name="peeAppendTimeMode" value="default" checked /> ${t('defaultTime')}
        </label>
        <input type="time" class="edit-input" id="peeAppendTime" value="${new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" })}" style="width:110px;font-size:12px;padding:6px 8px;" />
      </div>` : ""}
      <div class="pee-amount-selector-add" style="margin-top:6px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <span style="font-size:10px;color:var(--muted);white-space:nowrap;">${t('peeAmountLabel')}</span>
        ${peeAmounts.map((label, i) => `<button class="pee-amount-btn-sm" data-amount="${i+1}">${label}</button>`).join('')}
      </div>
      <div class="pee-color-picker-add" style="margin-top:6px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span style="font-size:11px;color:var(--muted);">${t('peeColorLabel')}:</span>
        ${peeColors.map((label, i) => `<button class="pee-color-btn-sm" data-color="${i+1}" data-tooltip="${label}" style="background:${PEE_COLOR_MAP[i] || '#eee'};"></button>`).join('')}
        <span id="peeAppendColorLabel" style="font-size:11px;color:var(--pee);font-weight:600;"></span>
      </div>
      <div class="edit-input-row" style="margin-top:8px;">
        <input class="edit-input" type="text" id="peeAppendRemark" placeholder="${t('remarkPlaceholder')}" maxlength="50" style="font-size:11px;" />
      </div>
      <button class="edit-save-btn" id="peeAppendBtn" style="background:var(--pee);font-size:12px;padding:6px 12px;margin-top:6px;">${t('appendRecordBtn')}</button>
    </div>
  `;

  (function bindPeeAppend() {
    const appendBtn = document.getElementById("peeAppendBtn");
    if (!appendBtn) return;
    // 追加区块：作用域限定在自己的容器里（与拉屎模块一致）
    const appendAmountBtns = editModalBody.querySelectorAll(".pee-amount-selector-add .pee-amount-btn-sm");
    const appendColorBtns = editModalBody.querySelectorAll(".pee-color-picker-add .pee-color-btn-sm");
    const bindToggle = (btns) => {
      btns.forEach(btn => {
        btn.addEventListener("click", () => {
          const wasActive = btn.classList.contains("active");
          btns.forEach(b => b.classList.remove("active"));
          if (!wasActive) btn.classList.add("active");
        });
      });
    };
    bindToggle(appendAmountBtns);
    appendColorBtns.forEach(btn => {
      btn.addEventListener("click", () => {
        const wasActive = btn.classList.contains("active");
        appendColorBtns.forEach(b => b.classList.remove("active"));
        if (!wasActive) btn.classList.add("active");
        const labelEl = document.getElementById("peeAppendColorLabel");
        if (labelEl) labelEl.textContent = wasActive ? "" : (btn.dataset.tooltip || "");
      });
    });
    appendBtn.addEventListener("click", () => {
      let addAmount = 0;
      appendAmountBtns.forEach(btn => { if (btn.classList.contains("active")) addAmount = parseInt(btn.dataset.amount); });
      let addColor = 0;
      appendColorBtns.forEach(btn => { if (btn.classList.contains("active")) addColor = parseInt(btn.dataset.color); });
      const remark = document.getElementById("peeAppendRemark").value.trim();
      const timeVal = document.getElementById("peeAppendTime")?.value || "";
      const recordTime = timeVal ? (() => { const [h, m] = timeVal.split(":"); return `${h.padStart(2,"0")}:${m.padStart(2,"0")}`; })() : new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
      chrome.storage.local.get(["peeRecords"], (data) => {
        const records = data.peeRecords || {};
        if (!records[dateStr]) records[dateStr] = [];
        const newRec = { time: recordTime, remark, timestamp: Date.now(), isBackfill: !isToday };
        if (addAmount > 0) newRec.amount = addAmount;
        if (addColor > 0) newRec.color = addColor;
        records[dateStr].push(newRec);
        persistRecords('peeRecords', records, () => {
          showToast(isToday ? "💧 " + t('checkinSuccess') : "💧 " + t('makeUpCheckinSuccess'), undoToastOpts());
          renderPeeCalendar();
          updatePeeTodayStatus();
          updatePeeStats();
          chrome.storage.local.get(["peeRecords"], (d) => {
            showPeeEditModal(dateStr, d.peeRecords[dateStr] || []);
          });
        });
      });
    });
  })();

  // 单条记录内的尿量 / 颜色：就地保存 + 只切 class（不再整弹窗重渲染，
  // 否则会清空用户正在填写的「追加记录」表单）
  function togglePeeRecordField(btn, field, value, container) {
    const idx = Number(btn.dataset.idx);
    const wasActive = btn.classList.contains("active");
    if (container) container.querySelectorAll("button").forEach(b => b.classList.remove("active"));
    if (!wasActive) btn.classList.add("active");
    chrome.storage.local.get(["peeRecords"], (data) => {
      const records = data.peeRecords || {};
      const rec = records[currentEditDate] && records[currentEditDate][idx];
      if (!rec) return;
      rec[field] = (rec[field] === value) ? null : value;
      persistRecords('peeRecords', records, () => {
        renderPeeCalendar();
        updatePeeTodayStatus();
        updatePeeStats();
      });
    });
  }

  // 尿量按钮点击事件（仅限单条记录的操作区）
  editModalBody.querySelectorAll(".pee-amount-selector[data-record-idx] .pee-amount-btn-sm").forEach(btn => {
    btn.addEventListener("click", () => {
      togglePeeRecordField(btn, "amount", Number(btn.dataset.amount), btn.closest(".pee-amount-selector"));
    });
  });

  // 尿液颜色按钮点击事件（仅限单条记录的颜色选择区）
  editModalBody.querySelectorAll(".pee-color-selector .pee-color-btn-sm").forEach(btn => {
    btn.addEventListener("click", () => {
      togglePeeRecordField(btn, "color", Number(btn.dataset.color), btn.closest(".pee-color-selector"));
    });
  });
}

function openPeeEditForm(idx) {
  document.getElementById("peeEditForm" + idx).style.display = "block";
  document.getElementById("peeContent" + idx).style.display = "none";
}

function savePeeRecord(idx) {
  const newRemark = document.getElementById("peeEditContent" + idx).value.trim();
  
  chrome.storage.local.get(["peeRecords"], (data) => {
    const records = data.peeRecords || {};
    if (records[currentEditDate] && records[currentEditDate][idx]) {
      records[currentEditDate][idx].remark = newRemark;
      persistRecords('peeRecords', records, () => {
        showToast(t("toastEditSuccess"), undoToastOpts());
        renderPeeCalendar();
        updatePeeTodayStatus();
        updatePeeStats();
        chrome.storage.local.get(["peeRecords"], (d) => {
          if (d.peeRecords && d.peeRecords[currentEditDate]) {
            showPeeEditModal(currentEditDate, d.peeRecords[currentEditDate]);
          }
        });
      });
    }
  });
}

function deletePeeRecord(idx, dateStr) {
  showConfirm(t("confirmDeleteRecord"), () => {
    const targetDate = dateStr || currentEditDate;
    const isModal = !dateStr;

    _deleteRecordFromStorage("peeRecords", targetDate, idx, (records, targetDate, isEmpty) => {
      // Toast is already shown by the helper function
      renderPeeCalendar();
      updatePeeTodayStatus();
      updatePeeStats();
      if (isModal) {
        if (isEmpty) {
          hideEditModal();
        } else {
          showPeeEditModal(targetDate, records[targetDate]);
        }
      }
    });
  });
}

function showPeeTooltip(e, dateStr) {
  clearTimeout(peeTooltipTimeout);
  peeTooltipTimeout = setTimeout(() => {
    chrome.storage.local.get(["peeRecords"], (data) => {
      const records = data.peeRecords || {};
      const dayRecords = records[dateStr] || [];
      document.getElementById("tooltipDate").textContent = formatDateDisplay(dateStr);
      const countEl = document.getElementById("tooltipCount");
      countEl.textContent = '💧 ' + dayRecords.length + t('times');
      countEl.classList.add("pee-count");

      if (dayRecords.length > 0) {
        const peeAmounts = t("peeAmounts") || [];
        const peeColors = t("peeColors") || [];
        document.getElementById("tooltipRecords").innerHTML = dayRecords.map((rec, i) => {
          let amountInfo = "";
          if (rec.amount) {
            amountInfo = `<span style="color:var(--pee);font-weight:600;margin-left:4px;">${peeAmounts[rec.amount - 1] || ""}</span>`;
          }
          let colorInfo = "";
          if (rec.color) {
            const colorHex = PEE_COLOR_MAP[rec.color - 1] || '#eee';
            const colorLabel = peeColors[rec.color - 1] || "";
            colorInfo = ` <span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${colorHex};vertical-align:middle;margin-left:4px;" data-tooltip="${colorLabel}"></span>`;
          }
          return `
          <div class="tooltip-record">
            <div class="tooltip-record-time">${isTimeShown("pee") ? t('peeRecord', { num: i + 1, time: rec.time }) : recordLabelWithoutTime("pee", { num: i + 1 })} ${amountInfo}${colorInfo}</div>
            ${rec.remark ? `<div class="tooltip-record-remark">${rec.remark}</div>` : ""}
          </div>
        `;
        }).join("");
      } else {
        document.getElementById("tooltipRecords").innerHTML = '<div class="tooltip-empty">' + t('tooltipEmptyRecord') + '</div>';
      }

      positionTooltip(e);
      activeTooltipDate = dateStr;
      activeTooltipType = "pee";
      document.getElementById("tooltip").classList.remove("tip-todo");
      document.getElementById("tooltip").classList.add("show");
    });
  }, 100);
}

function hidePeeTooltip(e) {
  clearTimeout(peeTooltipTimeout);
  if (e && tooltipEl.contains(e.relatedTarget)) return;
  tooltipHideTimeout = setTimeout(() => {
    document.getElementById("tooltip").classList.remove("show");
  }, 200);
}

// ==================== 尿量选择器 ====================
let selectedPeeAmount = 0; // 0=未选, 1=少, 2=中, 3=多
const peeAmountBtns = document.getElementById("peeAmountBtns");

function renderPeeAmountSelector() {
  const amounts = t("peeAmounts") || [];
  if (!peeAmountBtns) return;
  peeAmountBtns.innerHTML = amounts.map((label, i) =>
    `<button class="pee-amount-btn" data-amount="${i+1}">${label}</button>`
  ).join("");

  peeAmountBtns.querySelectorAll(".pee-amount-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const amount = parseInt(btn.dataset.amount);
      if (selectedPeeAmount === amount) {
        selectedPeeAmount = 0;
        btn.classList.remove("active");
      } else {
        selectedPeeAmount = amount;
        peeAmountBtns.querySelectorAll(".pee-amount-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
      }
    });
  });
}

function clearPeeAmount() {
  selectedPeeAmount = 0;
  peeAmountBtns?.querySelectorAll(".pee-amount-btn").forEach(b => b.classList.remove("active"));
}

// ==================== 尿液颜色选择器 ====================
const PEE_COLOR_MAP = [
  "#e8f4f8",   // 1: 透明/极淡
  "#ffffcc",   // 2: 淡黄
  "#ffcc00",   // 3: 黄色
  "#ff9900",   // 4: 深黄
  "#c87533",   // 5: 茶色/琥珀
  "#8b4513"    // 6: 异常深褐色
];

const POOP_COLOR_MAP = [
  "#8B5E3C",   // 1: 深褐色 Dark Brown
  "#C4A882",   // 2: 浅褐色 Light Brown
  "#E5A443",   // 3: 黄色 Yellow
  "#6B8E23",   // 4: 绿色 Green
  "#2C2C2C",   // 5: 黑色 Black
  "#C0392B",   // 6: 红色 Red
  "#C0BDB8"    // 7: 灰白色 Clay/Grey
];

let selectedPeeColor = 0; // 0=未选, 1~6 对应颜色

function renderPeeColorSelector() {
  const colors = t("peeColors") || [];
  const container = document.getElementById("peeColorBtns");
  if (!container) return;
  container.innerHTML = colors.map((label, i) =>
    `<button class="pee-color-btn" data-color="${i+1}" data-tooltip="${label}" style="background:${PEE_COLOR_MAP[i] || '#eee'};"></button>`
  ).join("");

  container.querySelectorAll(".pee-color-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const color = parseInt(btn.dataset.color);
      if (selectedPeeColor === color) {
        selectedPeeColor = 0;
        btn.classList.remove("active");
      } else {
        selectedPeeColor = color;
        container.querySelectorAll(".pee-color-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
      }
    });
  });
}

function clearPeeColor() {
  selectedPeeColor = 0;
  const container = document.getElementById("peeColorBtns");
  container?.querySelectorAll(".pee-color-btn").forEach(b => b.classList.remove("active"));
}

peeToggleBtn.addEventListener("click", () => {
  peeIsExpanded = !peeIsExpanded;
  peeToggleBtn.classList.toggle("collapsed", !peeIsExpanded);
  peeRecordsList.classList.toggle("collapsed", !peeIsExpanded);
});

peeRecordsHeader.addEventListener("click", (e) => {
  if (e.target === peeToggleBtn) return;
  peeIsExpanded = !peeIsExpanded;
  peeToggleBtn.classList.toggle("collapsed", !peeIsExpanded);
  peeRecordsList.classList.toggle("collapsed", !peeIsExpanded);
});

peeCheckinBtn.addEventListener("click", () => {
  const today = getToday();
  const time = new Date().toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
  const remark = peeRemarkInput.value.trim();

  chrome.storage.local.get(["peeRecords"], (data) => {
    const records = data.peeRecords || {};
    if (!records[today]) records[today] = [];
    records[today].push({ time, remark, amount: selectedPeeAmount, color: selectedPeeColor, timestamp: Date.now() });
    persistRecords('peeRecords', records, () => {
      peeRemarkInput.value = "";
      renderPeeCalendar();
      updatePeeTodayStatus();
      updatePeeStats();
      showToast(t("toastPeeRecorded"), undoToastOpts());
      clearPeeAmount();
      clearPeeColor();
    });
  });
});

// 撒尿页面：自动同步当天的饮食备注
function syncMealRemarkToPee() {
  const today = getToday();
  chrome.storage.local.get(["mealRecords"], (data) => {
    const mealRecords = data.mealRecords || {};
    const todayMeals = mealRecords[today] || [];
    
    if (todayMeals.length > 0) {
      // 收集所有饮食备注和评价
      const remarks = todayMeals
        .filter(m => m.remark)
        .map(m => m.remark);
      const ratings = todayMeals
        .filter(m => m.rating)
        .map(m => `${m.rating}/5 ${getRatingText(m.rating)}`);
      
      let syncText = "";
      if (remarks.length > 0) {
        syncText += t('mealRemarkLabel') + ': ' + remarks.join("; ");
      }
      if (ratings.length > 0) {
        syncText += (syncText ? " | " : "") + `${t('rateLabelShort')}: ${ratings.join(", ")}`;
      }
      
      if (syncText && peeRemarkInput) {
        // 如果备注框为空，自动填充；否则追加
        if (!peeRemarkInput.value.trim()) {
          peeRemarkInput.value = syncText;
          showToast(t("toastRemarkSynced"));
        }
      }
    }
  });
}

function updatePeeTodayStatus() {
  const today = getToday();
  chrome.storage.local.get(["peeRecords"], (data) => {
    const records = data.peeRecords || {};
    const todayRecord = records[today];
    if (todayRecord && todayRecord.length > 0) {
      peeTodaySection.style.display = "block";
      peeTodayCount.textContent = todayRecord.length;
      const peeAmounts = t("peeAmounts") || [];
      const peeColors = t("peeColors") || [];
      peeRecordsList.innerHTML = todayRecord.map((rec, idx) => {
        const amountText = rec.amount ? ` 💧${peeAmounts[rec.amount - 1] || ""}` : "";
        const colorDot = rec.color ? `<span class="record-color-dot" style="background:${PEE_COLOR_MAP[rec.color - 1] || '#eee'};" data-tooltip="${peeColors[rec.color - 1] || ""}"></span>` : "";
        return `
        <div class="record-item" data-index="${idx}">
          ${isTimeShown("pee") ? `<span class="record-time pee-time">${rec.time}</span>` : ""}
          <span class="record-remark">${rec.remark || t('noRemark')}${amountText}</span>
          ${colorDot}
          <div class="record-actions">
            <button class="record-action-btn edit-pee-record" data-index="${idx}" data-tooltip="editTitle">✏️</button>
            <button class="record-action-btn delete-pee-record" data-index="${idx}" data-tooltip="deleteTitle">🗑️</button>
          </div>
        </div>
      `;
      }).join("");

    } else {
      peeTodaySection.style.display = "none";
    }
  });
}

function updatePeeStats() {
  chrome.storage.local.get(["peeRecords"], (data) => {
    const records = data.peeRecords || {};
    let count = 0;
    let dayCount = 0;
    const allTimestamps = [];

    if (peeStatsMode === "week") {
      const range = getWeekRange();
      const cur = new Date(range.start);
      const end = new Date(range.end);
      while (cur <= end) {
        const dateStr = formatDate(cur);
        const dayRecords = records[dateStr] || [];
        count += dayRecords.length;
        if (dayRecords.length > 0) dayCount++;
        dayRecords.forEach(rec => {
          if (rec.timestamp) allTimestamps.push(rec.timestamp);
        });
        cur.setDate(cur.getDate() + 1);
      }
      peeStatsLabel.textContent = t('weekTotal');
    } else {
      const range = getMonthRange();
      const cur = new Date(range.start);
      const end = new Date(range.end);
      while (cur <= end) {
        const dateStr = formatDate(cur);
        const dayRecords = records[dateStr] || [];
        count += dayRecords.length;
        if (dayRecords.length > 0) dayCount++;
        dayRecords.forEach(rec => {
          if (rec.timestamp) allTimestamps.push(rec.timestamp);
        });
        cur.setDate(cur.getDate() + 1);
      }
      peeStatsLabel.textContent = t('monthTotal');
    }

    peeStatsCount.textContent = count;

    const dailyAvg = dayCount > 0 ? (count / dayCount).toFixed(1) : "0";
    const dailyAvgEl = document.getElementById("peeDailyAvg");
    if (dailyAvgEl) dailyAvgEl.textContent = dailyAvg;

    let maxInterval = "--";
    let minInterval = "--";
    if (allTimestamps.length >= 2) {
      allTimestamps.sort((a, b) => a - b);
      const intervals = [];
      for (let i = 1; i < allTimestamps.length; i++) {
        intervals.push(Math.round((allTimestamps[i] - allTimestamps[i-1]) / 60000));
      }
      maxInterval = formatInterval(Math.max(...intervals));
      minInterval = formatInterval(Math.min(...intervals));
    }
    const maxEl = document.getElementById("peeMaxInterval");
    const minEl = document.getElementById("peeMinInterval");
    if (maxEl) maxEl.textContent = maxInterval;
    if (minEl) minEl.textContent = minInterval;
  });
}

function formatInterval(minutes) {
  if (minutes < 60) return minutes + t('unitMinutes');
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h + t('unitHours') + (m > 0 ? m + t('unitMinutes') : "");
}

peeWeekBtn.addEventListener("click", () => {
  peeStatsMode = "week";
  peeWeekBtn.classList.add("active");
  peeMonthBtn.classList.remove("active");
  updatePeeStats();
});

peeMonthBtn.addEventListener("click", () => {
  peeStatsMode = "month";
  peeMonthBtn.classList.add("active");
  peeWeekBtn.classList.remove("active");
  updatePeeStats();
});

document.getElementById("peePrevMonth").addEventListener("click", () => {
  peeMonth--;
  if (peeMonth < 0) { peeMonth = 11; peeYear--; }
  renderPeeCalendar();
});

document.getElementById("peeNextMonth").addEventListener("click", () => {
  peeMonth++;
  if (peeMonth > 11) { peeMonth = 0; peeYear++; }
  renderPeeCalendar();
});

// ==================== 编辑弹窗事件委托 ====================
// 使用事件委托处理编辑/删除按钮点击
editModalBody.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-action]");
  if (!btn) return;
  
  const action = btn.dataset.action;
  const idx = parseInt(btn.dataset.index, 10);
  
  // 饮食编辑
  if (action === "edit-eat") {
    document.getElementById("eatPreview" + idx).style.display = "none";
    document.getElementById("eatEditWrap" + idx).style.display = "block";

    // 绑定星级交互（5颗星，支持半星）
    const starContainer = document.getElementById("eatEditRatingStars" + idx);
    if (starContainer && !starContainer.dataset.bound) {
      starContainer.dataset.bound = "1";
      let editRating = parseFloat(document.getElementById("eatEditRating" + idx).value) || 0;

      // 初始化显示
      function updateEditStarsDisplay(rating) {
        starContainer.querySelectorAll(".edit-star").forEach((star, i) => {
          const starValue = i + 1;
          const fill = star.querySelector(".edit-fill");
          if (rating === 0) {
            fill.style.clipPath = "inset(0 100% 0 0)";
          } else if (starValue <= Math.floor(rating)) {
            fill.style.clipPath = "inset(0 0% 0 0)";
          } else if (starValue - 0.5 === rating) {
            fill.style.clipPath = "inset(0 50% 0 0)";
          } else {
            fill.style.clipPath = "inset(0 100% 0 0)";
          }
        });
      }
      updateEditStarsDisplay(editRating);

      starContainer.querySelectorAll(".edit-star").forEach((star, starIdx) => {
        star.addEventListener("mousemove", (e) => {
          const rect = star.getBoundingClientRect();
          const isLeftHalf = e.clientX - rect.left < rect.width / 2;
          const rating = isLeftHalf ? (starIdx + 0.5) : (starIdx + 1);
          starContainer.querySelectorAll(".edit-star").forEach((s, i) => {
            const starValue = i + 1;
            const fill = s.querySelector(".edit-fill");
            if (starValue <= Math.floor(rating)) {
              fill.style.clipPath = "inset(0 0% 0 0)";
            } else if (starValue - 0.5 === rating) {
              fill.style.clipPath = "inset(0 50% 0 0)";
            } else {
              fill.style.clipPath = "inset(0 100% 0 0)";
            }
          });
        });

        star.addEventListener("click", (e) => {
          const rect = star.getBoundingClientRect();
          const isLeftHalf = e.clientX - rect.left < rect.width / 2;
          const rating = isLeftHalf ? (starIdx + 0.5) : (starIdx + 1);
          editRating = editRating === rating ? 0 : rating;
          document.getElementById("eatEditRating" + idx).value = editRating;
          updateEditStarsDisplay(editRating);
          document.getElementById("eatEditRatingText" + idx).textContent = getRatingText(editRating);
        });
      });

      // 鼠标离开时恢复已选中的状态
      starContainer.addEventListener("mouseleave", () => {
        updateEditStarsDisplay(editRating);
      });
    }

    // 绑定饱腹感交互
    const fullnessContainer = document.getElementById("eatEditFullnessBtns" + idx);
    if (fullnessContainer && !fullnessContainer.dataset.bound) {
      fullnessContainer.dataset.bound = "1";
      fullnessContainer.querySelectorAll(".edit-fullness-btn").forEach(btn => {
        btn.addEventListener("click", () => {
          const level = parseInt(btn.dataset.level);
          const currentLevel = parseInt(document.getElementById("eatEditFullness" + idx).value) || 0;
          const newLevel = currentLevel === level ? 0 : level;
          document.getElementById("eatEditFullness" + idx).value = newLevel;
          fullnessContainer.querySelectorAll(".edit-fullness-btn").forEach(b => {
            b.classList.toggle("active", parseInt(b.dataset.level) === newLevel);
          });
        });
      });
    }

    // 绑定标签交互
    const tagsContainer = document.getElementById("eatEditTagsGrid" + idx);
    if (tagsContainer && !tagsContainer.dataset.bound) {
      tagsContainer.dataset.bound = "1";
      tagsContainer.querySelectorAll(".edit-tag-btn").forEach(btn => {
        btn.addEventListener("click", () => {
          btn.classList.toggle("active");
        });
      });
    }
  } else if (action === "cancel-eat") {
    // 取消编辑：收起编辑区、恢复预览，不改动数据
    document.getElementById("eatEditWrap" + idx).style.display = "none";
    document.getElementById("eatPreview" + idx).style.display = "";
  } else if (action === "save-eat") {
    const newType = document.getElementById("eatEditType" + idx).value;
    const newContent = document.getElementById("eatEditContent" + idx).value.trim();
    if (!newContent) { showToast(t("toastInputEmpty")); return; }
    // 获取编辑后的时间
    let newTime = null;
    const editTimeEl = document.getElementById("eatEditTime" + idx);
    if (editTimeEl && editTimeEl.value) {
      const [h, m] = editTimeEl.value.split(":");
      newTime = `${h.padStart(2,"0")}:${m.padStart(2,"0")}`;
    }
    // 获取编辑后的备注、评价、饱腹感和标签
    const newRemark = document.getElementById("eatEditRemark" + idx) ? document.getElementById("eatEditRemark" + idx).value.trim() : "";
    const newRating = document.getElementById("eatEditRating" + idx) ? parseFloat(document.getElementById("eatEditRating" + idx).value) || 0 : 0;
    const newFullness = document.getElementById("eatEditFullness" + idx) ? parseInt(document.getElementById("eatEditFullness" + idx).value) || undefined : undefined;
    const tagsGrid = document.getElementById("eatEditTagsGrid" + idx);
    const newTags = tagsGrid ? Array.from(tagsGrid.querySelectorAll(".edit-tag-btn.active")).map(b => b.dataset.tag) : undefined;

    chrome.storage.local.get(["mealRecords"], (data) => {
      const records = data.mealRecords || {};
      if (records[currentEditDate] && records[currentEditDate][idx]) {
        records[currentEditDate][idx].type = newType;
        records[currentEditDate][idx].content = newContent;
        records[currentEditDate][idx].remark = newRemark;
        records[currentEditDate][idx].rating = newRating;
        records[currentEditDate][idx].fullness = newFullness;
        records[currentEditDate][idx].tags = newTags && newTags.length > 0 ? newTags : undefined;
        if (newTime) records[currentEditDate][idx].time = newTime;
        persistRecords('mealRecords', records, () => {
          showToast(t("toastEditSuccess"), undoToastOpts());
          renderEatCalendar();
          updateMealRecords();
          chrome.storage.local.get(["mealRecords"], (d) => {
            if (d.mealRecords && d.mealRecords[currentEditDate]) {
              showEatEditModal(currentEditDate, d.mealRecords[currentEditDate]);
            }
          });
        });
      }
    });
  } else if (action === "delete-eat") {
    deleteEatRecord(idx);
  }
  
  // 排便编辑
  else if (action === "edit-poop") {
    const poopTimeForm = document.getElementById("poopEditFormTime" + idx);
    if (poopTimeForm) poopTimeForm.style.display = isTimeShown("poop") ? "flex" : "none";
    document.getElementById("poopEditForm" + idx).style.display = "block";
    document.getElementById("poopContent" + idx).style.display = "none";
  } else if (action === "cancel-poop") {
    // 取消编辑：收起输入、恢复原文案，不改动数据
    document.getElementById("poopEditFormTime" + idx).style.display = "none";
    document.getElementById("poopEditForm" + idx).style.display = "none";
    document.getElementById("poopContent" + idx).style.display = "block";
  } else if (action === "save-poop") {
    const newRemark = document.getElementById("poopEditContent" + idx).value.trim();
    // 获取编辑后的时间
    let newTime = null;
    const editTimeEl = document.getElementById("poopEditTime" + idx);
    if (editTimeEl && editTimeEl.value) {
      const [h, m] = editTimeEl.value.split(":");
      newTime = `${h.padStart(2,"0")}:${m.padStart(2,"0")}`;
    }
    chrome.storage.local.get(["poopRecords"], (data) => {
      const records = data.poopRecords || {};
      if (records[currentEditDate] && records[currentEditDate][idx]) {
        if (newTime) records[currentEditDate][idx].time = newTime;
        records[currentEditDate][idx].remark = newRemark;
        persistRecords('poopRecords', records, () => {
          showToast(t("toastEditSuccess"), undoToastOpts());
          renderPoopCalendar();
          updatePoopTodayStatus();
          updatePoopStats();
          chrome.storage.local.get(["poopRecords"], (d) => {
            if (d.poopRecords && d.poopRecords[currentEditDate]) {
              showPoopEditModal(currentEditDate, d.poopRecords[currentEditDate]);
            }
          });
        });
      }
    });
  } else if (action === "delete-poop") {
    deletePoopRecord(idx);
  }
  
  // 排尿编辑
  else if (action === "edit-pee") {
    const peeTimeForm = document.getElementById("peeEditFormTime" + idx);
    if (peeTimeForm) peeTimeForm.style.display = isTimeShown("pee") ? "flex" : "none";
    document.getElementById("peeEditForm" + idx).style.display = "block";
    document.getElementById("peeContent" + idx).style.display = "none";
  } else if (action === "cancel-pee") {
    // 取消编辑：收起输入、恢复原文案，不改动数据
    document.getElementById("peeEditFormTime" + idx).style.display = "none";
    document.getElementById("peeEditForm" + idx).style.display = "none";
    document.getElementById("peeContent" + idx).style.display = "block";
  } else if (action === "save-pee") {
    const newRemark = document.getElementById("peeEditContent" + idx).value.trim();
    // 获取编辑后的时间
    let newTime = null;
    const editTimeEl = document.getElementById("peeEditTime" + idx);
    if (editTimeEl && editTimeEl.value) {
      const [h, m] = editTimeEl.value.split(":");
      newTime = `${h.padStart(2,"0")}:${m.padStart(2,"0")}`;
    }
    chrome.storage.local.get(["peeRecords"], (data) => {
      const records = data.peeRecords || {};
      if (records[currentEditDate] && records[currentEditDate][idx]) {
        if (newTime) records[currentEditDate][idx].time = newTime;
        records[currentEditDate][idx].remark = newRemark;
        persistRecords('peeRecords', records, () => {
          showToast(t("toastEditSuccess"), undoToastOpts());
          renderPeeCalendar();
          updatePeeTodayStatus();
          updatePeeStats();
          chrome.storage.local.get(["peeRecords"], (d) => {
            if (d.peeRecords && d.peeRecords[currentEditDate]) {
              showPeeEditModal(currentEditDate, d.peeRecords[currentEditDate]);
            }
          });
        });
      }
    });
  } else if (action === "delete-pee") {
    deletePeeRecord(idx);
  }
});

// ==================== 监听来自后台脚本的消息 ====================
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "DRINK_RECORDED") {
    updateDrinkStats();
  }
});

// 兜底：监听 storage 变化，确保数据同步（sendMessage 可能因 popup 未打开而失败）
chrome.storage.onChanged.addListener((changes) => {
  if (changes.drinkRecords) {
    updateDrinkStats();
  }
});

// ==================== 主题系统 ====================
// 预设主题：在 themes.js 的 THEME_PRESETS 追加 + 在 i18n.js 补翻译，下拉框自动渲染。
// 自定义主题：存在 storage.local.customThemes，由 buildCustomTheme 从 4 个锚点色（背景主/副 + 按钮主/副）生成全部变量。

// 预设主题角标色（从 THEME_PRESETS 自动派生，消除双表维护）
const THEME_BADGE_COLOR = Object.fromEntries(
  Object.entries(THEME_PRESETS).map(([k, p]) => [k, p.vars && (p.vars["--badge"] || p.vars["--primary"]) || '#0b6bff'])
);

// 角标色统一解析：预设优先，其次自定义主题
// customs 可传入 storage 刚读到的快照，避免用到过期的内存副本（角标闪回旧色）
function themeBadgeColor(themeId, customs) {
  if (THEME_BADGE_COLOR[themeId]) return THEME_BADGE_COLOR[themeId];
  const rec = (customs || customThemes)[themeId];
  if (rec && rec.vars && rec.vars["--badge"]) return rec.vars["--badge"];
  return "#0b6bff";
}

// 角标文字色：自定义主题里单独指定过就用它（原样），否则按角标底色自动取白/深字
function themeBadgeTextColor(themeId, customs) {
  const rec = (customs || customThemes)[themeId];
  const custom = rec && rec.vars && rec.vars["--badge-text"];
  return custom || badgeTextColorOn(themeBadgeColor(themeId, customs));
}

const root = document.documentElement;
const bodyEl = document.body;
let currentThemeId = "default";
// 预设下拉里「自定义主题」模式选项的标识（不是真实主题 id）
const CUSTOM_MODE_ID = "__custom__";
// 预设下拉始终显示"上次用过的预设"，方便自定义主题和预设之间来回切
let currentPresetId = "default";
// 上次使用的自定义主题，切回「自定义主题」模式时优先恢复它
let selectedCustomThemeId = null;
let editingThemeId = null;

// 统一解析主题（预设 / 自定义）
function resolveTheme(themeId) {
  return getThemePreset(themeId, customThemes);
}

function themeLabel(themeId) {
  return t(themeDisplayName(themeId, customThemes));
}

// 用当前生成器重算自定义主题，旧数据/手改数据也能正常渲染
function normalizeCustomThemes(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  Object.entries(raw).forEach(([id, rec]) => {
    if (!rec || typeof rec !== "object" || !rec.anchors) return;
    const built = buildCustomTheme(rec.anchors);
    out[id] = {
      custom: true,
      label: String(rec.label || "").trim() || t("customThemeDefaultName"),
      anchors: built.anchors,
      dot: built.dot,
      vars: built.vars,
      bgGradient: built.bgGradient,
      // 必须带上：applyTheme 靠它决定挂不挂 dark 覆盖层（丢了这个字段深色主题会变"白卡片"）
      dataTheme: built.dataTheme,
      createdAt: typeof rec.createdAt === "number" ? rec.createdAt : Date.now()
    };
  });
  return out;
}

// 只写入 CSS 变量（不改动 currentThemeId），供应用主题与编辑器实时预览共用
// 上一个主题设过、但当前主题没有的变量必须显式清掉：
// 自定义主题会多出 --primary-text / --on-* 等派生变量，若残留到预设主题上会串味
let appliedThemeVarKeys = [];
function applyThemeObject(preset, dataTheme) {
  document.body.setAttribute("data-theme", dataTheme || "custom");
  // 自定义主题标记：深色预设那些"写死的背景/星点"规则要跳过（背景必须用用户选的色卡）
  document.body.classList.toggle("custom-theme", !!preset.custom);
  const nextKeys = Object.keys(preset.vars);
  appliedThemeVarKeys.forEach((k) => {
    if (!nextKeys.includes(k)) root.style.removeProperty(k);
  });
  Object.entries(preset.vars).forEach(([k, v]) => {
    root.style.setProperty(k, v);
  });
  appliedThemeVarKeys = nextKeys;
  bodyEl.style.background = preset.bgGradient;
}

// 第一个下拉的 trigger：处于自定义模式时显示「自定义主题」，避免显示预设名造成迷惑
function updatePrimaryTrigger() {
  const sw = document.getElementById("themeSwatch");
  const cur = document.getElementById("themeCurrent");
  const rec = customThemes[currentThemeId];
  if (rec) {
    if (sw) sw.style.background = rec.dot;
    if (cur) cur.textContent = t("customThemeMode");
    return;
  }
  const preset = THEME_PRESETS[currentThemeId] || THEME_PRESETS[currentPresetId] || THEME_PRESETS.default;
  if (sw) sw.style.background = preset.dot;
  if (cur) cur.textContent = t(preset.name);
}

// 第一个下拉：首项是「自定义主题」模式开关，选中它才会出现第二个「我的主题」下拉
function renderThemeOptions() {
  const menu = document.getElementById("themeMenu");
  if (!menu) return;
  menu.innerHTML = "";

  const modeItem = document.createElement("div");
  modeItem.className = "theme-item theme-item-mode";
  modeItem.dataset.theme = CUSTOM_MODE_ID;
  const modeDot = document.createElement("span");
  modeDot.className = "theme-dot theme-dot-rainbow";
  const modeLabel = document.createElement("span");
  modeLabel.className = "theme-label";
  modeLabel.textContent = t("customThemeMode");
  modeItem.append(modeDot, modeLabel);
  modeItem.addEventListener("click", activateCustomMode);
  menu.appendChild(modeItem);

  const divider = document.createElement("div");
  divider.className = "theme-divider";
  divider.style.margin = "4px 0";
  menu.appendChild(divider);

  Object.entries(THEME_PRESETS).forEach(([id, p]) => {
    const item = document.createElement("div");
    item.className = "theme-item" + (id === currentThemeId ? " active" : "");
    item.dataset.theme = id;
    item.innerHTML = `<span class="theme-dot" style="background:${p.dot}"></span><span class="theme-label"></span>`;
    item.querySelector(".theme-label").textContent = t(p.name);
    item.addEventListener("click", () => selectTheme(id));
    menu.appendChild(item);
  });
  updateThemeModeUI();
}

// 选中「自定义主题」模式：恢复上次用过的自定义主题；一个都没有则直接进编辑器
function activateCustomMode() {
  closeThemeDropdown();
  const ids = Object.keys(customThemes).sort(
    (a, b) => (customThemes[a].createdAt || 0) - (customThemes[b].createdAt || 0)
  );
  const pick = customThemes[selectedCustomThemeId] ? selectedCustomThemeId : (ids[0] || null);
  if (pick) {
    selectTheme(pick);
  } else {
    openCustomThemeEditor(null);
  }
}

// 同步模式态：非自定义模式时隐藏「我的主题」下拉，并刷新两边的选中高亮
function updateThemeModeUI() {
  const isCustom = !!customThemes[currentThemeId];
  const dd = document.getElementById("customThemeDropdown");
  if (dd) dd.classList.toggle("collapsed", !isCustom);
  document.querySelectorAll("#themeMenu .theme-item").forEach((it) => {
    if (it.classList.contains("theme-item-mode")) {
      it.classList.toggle("active", isCustom);
    } else {
      it.classList.toggle("active", !isCustom && it.dataset.theme === currentThemeId);
    }
  });
  document.querySelectorAll("#customThemeMenu .theme-item[data-theme]").forEach((it) => {
    it.classList.toggle("active", it.dataset.theme === currentThemeId);
  });
}

// 渲染「我的主题」下拉：自定义主题列表 + 新建入口
function renderCustomOptions() {
  const menu = document.getElementById("customThemeMenu");
  if (!menu) return;
  menu.innerHTML = "";
  const ids = Object.keys(customThemes).sort(
    (a, b) => (customThemes[a].createdAt || 0) - (customThemes[b].createdAt || 0)
  );
  if (!ids.length) {
    const empty = document.createElement("div");
    empty.className = "theme-item theme-item-empty";
    empty.textContent = t("customThemeNone");
    menu.appendChild(empty);
  }
  ids.forEach((id) => {
    const rec = customThemes[id];
    const item = document.createElement("div");
    item.className = "theme-item" + (id === currentThemeId ? " active" : "");
    item.dataset.theme = id;
    const dot = document.createElement("span");
    dot.className = "theme-dot";
    dot.style.background = rec.dot;
    const label = document.createElement("span");
    label.className = "theme-label";
    label.textContent = rec.label;
    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "theme-act";
    editBtn.dataset.act = "edit";
    editBtn.title = t("customThemeEdit");
    // 用内联 SVG 铅笔：✎ 在部分字体里会渲染成乱码
    editBtn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M4 20h4l10-10a2.83 2.83 0 0 0-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg>';
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "theme-act";
    delBtn.dataset.act = "del";
    delBtn.title = t("customThemeDelete");
    // 和铅笔一样用内联 SVG：字符 ✕ 的笔重和 SVG 铅笔不一致，两个图标并排会一轻一重
    delBtn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M6.5 6.5l11 11"/><path d="M17.5 6.5l-11 11"/></svg>';
    item.append(dot, label, editBtn, delBtn);
    item.addEventListener("click", (e) => {
      if (e.target.closest("[data-act]")) return;
      selectTheme(id);
    });
    item.querySelector('[data-act="edit"]').addEventListener("click", (e) => {
      e.stopPropagation();
      closeThemeDropdown();
      openCustomThemeEditor(id);
    });
    item.querySelector('[data-act="del"]').addEventListener("click", (e) => {
      e.stopPropagation();
      closeThemeDropdown();
      deleteCustomTheme(id);
    });
    menu.appendChild(item);
  });

  const divider = document.createElement("div");
  divider.className = "theme-divider";
  menu.appendChild(divider);

  const add = document.createElement("div");
  add.className = "theme-item theme-item-add";
  add.innerHTML = `<span class="theme-dot theme-dot-add">＋</span><span class="theme-label"></span>`;
  add.querySelector(".theme-label").textContent = t("customThemeNew");
  add.addEventListener("click", () => {
    closeThemeDropdown();
    openCustomThemeEditor(null);
  });
  menu.appendChild(add);

  updateCustomTriggerUI();
  updateThemeModeUI();
}

// 「我的主题」trigger：选中自定义主题才显示色块，否则虚线空态
function updateCustomTriggerUI() {
  const dd = document.getElementById("customThemeDropdown");
  const sw = document.getElementById("customThemeSwatch");
  const cur = document.getElementById("customThemeCurrent");
  if (!dd || !sw || !cur) return;
  const rec = customThemes[currentThemeId];
  if (rec) {
    dd.classList.remove("empty");
    sw.style.background = rec.dot;
    cur.textContent = rec.label;
  } else {
    dd.classList.add("empty");
    sw.style.background = "transparent";
    cur.textContent = t("customThemeMode");
  }
}

// 选择并应用主题
function selectTheme(themeId) {
  const preset = resolveTheme(themeId);
  if (!preset) return;
  applyTheme(themeId);
  closeThemeDropdown();
  const payload = { selectedTheme: themeId };
  if (preset.custom) {
    selectedCustomThemeId = themeId;
    payload.selectedCustomTheme = themeId;
  } else {
    payload.selectedPresetTheme = themeId;
  }
  // 与 selectedTheme 同一次写入，SW 唤醒时缓存立刻可用（否则会先闪回上一个主题的颜色）
  payload.badgeColorCache = { theme: themeId, color: themeBadgeColor(themeId) };
  chrome.storage.local.set(payload, () => {
    showToast(t("toastThemeSwitched", { theme: themeLabel(themeId) }));
  });
  updateBadge();
}

// 关闭下拉菜单（两个下拉一起关）
function closeThemeDropdown() {
  ["themeDropdown", "customThemeDropdown"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.classList.remove("open");
  });
}

function applyTheme(themeId) {
  const preset = resolveTheme(themeId);
  if (!preset) return;
  currentThemeId = themeId;

  // 深色自定义主题复用现成 dark 覆盖规则；浅色自定义主题走 custom（不套任何主题覆盖）
  // 必须【按背景色现算】优先：存下来的 dataTheme 可能是旧判据算错的（浅紫主题被当成深色），
  // 只有现算才能让老主题在下一次打开时自动修好，不用用户重新保存一遍。
  const dataTheme = customThemeDataAttr(preset) || preset.dataTheme || themeId;
  applyThemeObject(preset, dataTheme);

  // 预设 trigger 固定显示"上次用过的预设"，避免被自定义主题改写后无从切回
  if (!preset.custom) currentPresetId = themeId;
  if (!THEME_PRESETS[currentPresetId]) currentPresetId = "default";
  updatePrimaryTrigger();
  updateCustomTriggerUI();
  updateThemeModeUI();
}

// ==================== 自定义主题编辑器 ====================

// ==================== 4 个锚点色（背景主/副 + 按钮主/副） ====================
// 用户指谁就是谁（不再"智能分配"角色）；文字色与其余派生值由 themes.js 按对比度算出来。

const CT_COLOR_FIELDS = [
  ["ctBgMain", "bg"],       // 背景主色
  ["ctBgSub", "bg2"],       // 背景副色
  ["ctBtnMain", "primary"], // 按钮主色
  ["ctBtnSub", "primary2"]  // 按钮副色
];

// 老主题可能存过第 4 个"点缀色"（经期色）：编辑时悄悄带过去，用户没动色就不该把它丢掉
let ctEditingAccent = null;
// 角标色／角标文字色是否"自动"（true = 自动派生；用户改过色块就变 false）
let ctBadgeAuto = true;
let ctBadgeTextAuto = true;
// 「适配浏览器主题」的种子色（存在 storage.browserSeedColor）：取一次色，以后一键生成整套。
// Chrome 没有读浏览器主题色的 API，所以只能"记住一次"。
let ctBrowserSeed = null;

const isHexColor = (v) => /^#[0-9a-fA-F]{6}$/.test(String(v || ""));

function setEditorColor(id, color) {
  const el = document.getElementById(id);
  if (el && isHexColor(color)) el.value = color;
}

// 角标两个色块：自动模式下回显"算出来的那个色"，并把「自动」按钮点亮
function syncEditorBadge(anchors, built) {
  const setRow = (inputId, autoBtnId, auto, color) => {
    const input = document.getElementById(inputId);
    const btn = document.getElementById(autoBtnId);
    if (btn) btn.classList.toggle("active", auto);
    if (auto && input && isHexColor(color)) input.value = color;
  };
  setRow("ctBadge", "ctBadgeAuto", ctBadgeAuto, built.vars["--badge"]);
  setRow("ctBadgeText", "ctBadgeTextAuto", ctBadgeTextAuto, built.vars["--badge-text"]);
}

// 编辑器 → 锚点（4 个颜色 + 名称 + 老主题保留的点缀色 + 单独指定过的角标色/角标文字色）
function currentEditorAnchors() {
  const anchors = {};
  CT_COLOR_FIELDS.forEach(([id, key]) => {
    const el = document.getElementById(id);
    if (el) anchors[key] = el.value;
  });
  if (isHexColor(ctEditingAccent)) anchors.accent = ctEditingAccent;
  const badgeEl = document.getElementById("ctBadge");
  if (!ctBadgeAuto && badgeEl && isHexColor(badgeEl.value)) anchors.badge = badgeEl.value;
  const badgeTextEl = document.getElementById("ctBadgeText");
  if (!ctBadgeTextAuto && badgeTextEl && isHexColor(badgeTextEl.value)) anchors.badgeText = badgeTextEl.value;
  const nameEl = document.getElementById("ctName");
  anchors.name = nameEl ? nameEl.value : "";
  return anchors;
}

// 一键填满 4 个色槽（角标色/文字色的"自动"状态保持用户原样）
function applyEditorColors(colors) {
  setEditorColor("ctBgMain", colors.bg);
  setEditorColor("ctBgSub", colors.bg2);
  setEditorColor("ctBtnMain", colors.primary);
  setEditorColor("ctBtnSub", colors.primary2);
  updateCustomThemePreview();
}

// ==================== 适配浏览器主题（点一下 = 取色 + 生成整套） ====================
// Chrome 不开放读取浏览器主题色的 API，所以只能靠屏幕取色器点一下
// （Chrome 工具栏/新标签页背景就是主题色）。取到的色会存进 storage 并显示在按钮下方，
// 作为"上次取的颜色"记录；再点一次按钮就重新取 —— 只留这一个入口，
// 免得「适配」和「重新取色」两个按钮都像在取色，让人误会哪个才生效。
function syncSeedHint() {
  const text = document.getElementById("ctSeedText");
  if (text) {
    text.textContent = ctBrowserSeed
      ? t("customThemeSeedIs", { color: ctBrowserSeed.toUpperCase() })
      : t("customThemeSeedNone");
  }
}

function loadBrowserSeed(cb) {
  chrome.storage.local.get(["browserSeedColor"], (d) => {
    ctBrowserSeed = isHexColor(d && d.browserSeedColor) ? String(d.browserSeedColor).toLowerCase() : null;
    syncSeedHint();
    if (cb) cb();
  });
}

// 用记好的种子色生成整套。浅色/深色由【吸到的那个色】本身决定：
// 浅色种子 → 浅色主题，深色种子 → 深色主题（主要作用在背景上）；
// 不再跟随系统深浅 —— 系统深色 + Chrome 主题浅色时，跟随系统会与用户预期相反。
function fitBrowserTheme() {
  if (!isHexColor(ctBrowserSeed)) return false;
  const colors = themeColorsFromSeed(ctBrowserSeed);
  if (!colors) return false;
  // 角标色/角标文字色也要一起适配：重置回「自动」→ 跟随这次派生出来的按钮主色。
  // 不重置的话，主题里存过的旧角标色会留着一个跟新配色完全不搭的颜色
  // （用户实测踩过：角标一直是 #9A3F3F 砖红，来自早已删掉的「预设色卡」时代）。
  ctBadgeAuto = true;
  ctBadgeTextAuto = true;
  applyEditorColors(colors);
  showToast(t("customThemeFitDone", { color: ctBrowserSeed.toUpperCase() }));
  return true;
}

// 屏幕取色（EyeDropper）：必须在用户点击的手势里同步调用，否则浏览器会拒绝打开
function pickBrowserSeed() {
  if (typeof window.EyeDropper !== "function") {
    showToast(t("customThemePickUnsupported"));
    return;
  }
  new window.EyeDropper().open().then((res) => {
    const hex = String((res && res.sRGBHex) || "").toLowerCase();
    if (!isHexColor(hex)) return;
    ctBrowserSeed = hex;
    chrome.storage.local.set({ browserSeedColor: hex });
    syncSeedHint();
    showToast(t("customThemeSeedRemembered", { color: hex.toUpperCase() }));
    fitBrowserTheme();
  }).catch(() => {
    // 用户取消取色：什么都不做
  });
}

// 配色体检条：只针对用户自己调出来的颜色提示 + 给一键修正
function updateAuditUI(anchors) {
  const box = document.getElementById("ctAudit");
  const text = document.getElementById("ctAuditText");
  const fixBtn = document.getElementById("ctAuditFix");
  if (!box || !text) return;
  const report = auditThemeColors(anchors);
  if (report.ok) {
    box.className = "ct-audit ok";
    text.textContent = t("customThemeAuditOk");
    if (fixBtn) fixBtn.style.display = "none";
    return;
  }
  box.className = "ct-audit warn";
  text.textContent = report.issues.includes("mainBg")
    ? t("customThemeAuditMainBg")
    : t("customThemeAuditBtnSub");
  if (fixBtn) fixBtn.style.display = "";
}

// 实时预览：生成结果直接套到 popup 上，所见即所得
// 文字深浅与文字色由生成器按背景 / 按钮色自动分配，编辑器不提供开关
function updateCustomThemePreview() {
  const anchors = currentEditorAnchors();
  const built = buildCustomTheme(anchors);
  const dot = document.getElementById("ctPreviewDot");
  if (dot) dot.style.background = built.dot;
  const nm = document.getElementById("ctPreviewName");
  if (nm) nm.textContent = String(anchors.name || "").trim() || t("customThemeDefaultName");
  syncEditorBadge(anchors, built);
  updateAuditUI(anchors);
  applyThemeObject(built, built.dataTheme);
  return built;
}

function openCustomThemeEditor(themeId) {
  const modal = document.getElementById("customThemeModal");
  if (!modal) return;
  editingThemeId = themeId || null;
  const rec = themeId ? customThemes[themeId] : null;
  const nameEl = document.getElementById("ctName");
  if (nameEl) nameEl.value = rec ? rec.label : t("customThemeDefaultName");
  // 把（可能是老格式的）锚点展开成 4 个颜色回显
  const a = resolveAnchors(rec ? rec.anchors : null);
  setEditorColor("ctBgMain", a.bg);
  setEditorColor("ctBgSub", a.bg2);
  setEditorColor("ctBtnMain", a.primary);
  setEditorColor("ctBtnSub", a.primary2);
  ctEditingAccent = a.accent || null;
  ctBadgeAuto = !isHexColor(a.badge);
  if (!ctBadgeAuto) setEditorColor("ctBadge", a.badge);
  ctBadgeTextAuto = !isHexColor(a.badgeText);
  if (!ctBadgeTextAuto) setEditorColor("ctBadgeText", a.badgeText);
  modal.classList.remove("hidden");
  loadBrowserSeed();
  updateCustomThemePreview();
}

function closeCustomThemeEditor() {
  const modal = document.getElementById("customThemeModal");
  if (modal) modal.classList.add("hidden");
  editingThemeId = null;
  applyTheme(currentThemeId); // 丢弃预览，回到当前主题
}

function saveCustomTheme() {
  const anchors = currentEditorAnchors();
  const built = buildCustomTheme(anchors);
  const label = String(anchors.name || "").trim() || t("customThemeDefaultName");
  const id = editingThemeId || (CUSTOM_THEME_PREFIX + Date.now().toString(36));
  const prev = customThemes[id];
  const themesSnapshot = JSON.parse(JSON.stringify(customThemes)); // 保存前快照（Ctrl+Z 用）
  customThemes[id] = {
    custom: true,
    label,
    anchors: built.anchors,
    dot: built.dot,
    vars: built.vars,
    bgGradient: built.bgGradient,
    dataTheme: built.dataTheme,
    createdAt: (prev && prev.createdAt) || Date.now()
  };
  pushUndo("customThemes", themesSnapshot, customThemes, editingThemeId ? "edit" : "add");
  chrome.storage.local.set(
    { customThemes, badgeColorCache: { theme: id, color: built.vars["--badge"] } },
    () => {
    const modal = document.getElementById("customThemeModal");
    if (modal) modal.classList.add("hidden");
    editingThemeId = null;
    selectedCustomThemeId = id;
    applyTheme(id);
    renderCustomOptions();
    chrome.storage.local.set({ selectedTheme: id, selectedCustomTheme: id }, () => {
      showToast(t("customThemeSaved"), undoToastOpts());
      updateBadge();
    });
  });
}

function deleteCustomTheme(themeId) {
  showConfirm(t("customThemeDeleteConfirm"), () => {
    pushUndo("customThemes", customThemes, null, "delete"); // 删除前快照
    delete customThemes[themeId];
    if (selectedCustomThemeId === themeId) {
      selectedCustomThemeId = null;
      chrome.storage.local.set({ selectedCustomTheme: null });
    }
    chrome.storage.local.set({ customThemes }, () => {
      if (currentThemeId === themeId) {
        const fallback = THEME_PRESETS[currentPresetId] ? currentPresetId : "default";
        applyTheme(fallback);
        // 与 selectedTheme 同一次写入，避免 SW 用旧缓存闪回被删主题的角标色
        chrome.storage.local.set(
          { selectedTheme: fallback, badgeColorCache: { theme: fallback, color: themeBadgeColor(fallback) } },
          () => {
            renderCustomOptions();
            renderThemeOptions();
            updateBadge();
            showToast(t("customThemeDeleted"), undoToastOpts());
          }
        );
        return;
      }
      renderCustomOptions();
      renderThemeOptions();
      updateBadge();
      showToast(t("customThemeDeleted"), undoToastOpts());
    });
  });
}

function loadTheme() {
  chrome.storage.local.get(
    ["selectedTheme", "selectedPresetTheme", "selectedCustomTheme", "customThemes"],
    (data) => {
    customThemes = normalizeCustomThemes(data.customThemes);
    // 一键修复：规范化结果与存储不一致（旧判据算出的明暗/派生色）就写回一次，
    // 之后两边一致不再写。老主题因此不需要用户重新保存就能修好。
    try {
      if (JSON.stringify(customThemes) !== JSON.stringify(data.customThemes || {})) {
        chrome.storage.local.set({ customThemes });
      }
    } catch (e) {
      // 序列化失败（异常数据）就只修内存里的，别阻塞主题加载
    }
    currentPresetId = THEME_PRESETS[data.selectedPresetTheme] ? data.selectedPresetTheme : "default";
    selectedCustomThemeId = data.selectedCustomTheme || null;

    let themeId = data.selectedTheme || "default";
    // 已删除的主题（旧的暗色主题、被删掉的自定义主题）回退到默认，并写回存储
    if (!resolveTheme(themeId)) {
      themeId = "default";
      chrome.storage.local.set({ selectedTheme: "default" });
    }
    renderThemeOptions();
    renderCustomOptions();
    applyTheme(themeId);
  });
}

loadTheme();

// ==================== 自定义滚动条（替代原生，随主题变色） ====================
function initCustomScrollbar() {
  const bar = document.getElementById("customScrollbar");
  const thumb = bar ? bar.querySelector(".custom-scrollbar-thumb") : null;
  if (!bar || !thumb) return;

  // 调试开关：定位根因后改为 false 删除日志
  const DEBUG = false;
  const dlog = (...a) => { if (DEBUG) console.log("[scrollbar]", ...a); };

  let active = null; // { el, type: "viewport" | "bounded" }

  // 所有需要自定义滚动条接管的有界滚动容器（页面内列表 + 弹窗 body）
  const BOUNDED_SCROLLABLE_IDS = [
    "reminderModalBody",
    "reminderList",
    "mealRecords",
    "poopRecordsList",
    "peeRecordsList",
    "periodCycleTable",
    "tooltipRecords"
  ];

  let activeBounded = null; // 最近被滚动过的有界容器（用于页面内的记录列表等）

  function isBoundedScrollable(el) {
    if (!el || !el.classList) return false;
    if (el.id === "sidebarPanel" || el.classList.contains("tag-modal-body") || el.classList.contains("badge-modal")) return true;
    return BOUNDED_SCROLLABLE_IDS.includes(el.id);
  }

  // 判定当前活动滚动容器
  // 有界容器（sidebar / 弹窗 / 页面内列表）优先；否则主 popup 视为"视口型"
  function getActiveContainer() {
    const tagModal = document.getElementById("tagModal");
    if (tagModal && tagModal.classList.contains("active")) {
      const body = tagModal.querySelector(".tag-modal-body");
      if (body && body.scrollHeight > body.clientHeight) return { el: body, type: "bounded" };
    }
    const mealDefaultModal = document.getElementById("mealDefaultTimeModal");
    if (mealDefaultModal && mealDefaultModal.classList.contains("active")) {
      const body = mealDefaultModal.querySelector(".tag-modal-body");
      if (body && body.scrollHeight > body.clientHeight) return { el: body, type: "bounded" };
    }
    const badgeModal = document.getElementById("badgeModalOverlay");
    if (badgeModal && !badgeModal.classList.contains("hidden")) {
      const body = badgeModal.querySelector(".badge-modal");
      if (body && body.scrollHeight > body.clientHeight) return { el: body, type: "bounded" };
    }
    const reminderModal = document.getElementById("reminderModal");
    if (reminderModal && reminderModal.classList.contains("show")) {
      const body = reminderModal.querySelector(".reminder-modal-body");
      if (body && body.scrollHeight > body.clientHeight) return { el: body, type: "bounded" };
    }
    const sidebar = document.getElementById("sidebarPanel");
    if (sidebar && sidebar.classList.contains("open")) {
      if (sidebar.scrollHeight > sidebar.clientHeight) return { el: sidebar, type: "bounded" };
    }

    // 页面内滚动容器：最近被滚动过的优先
    if (activeBounded && activeBounded.isConnected && activeBounded.offsetParent !== null) {
      if (activeBounded.scrollHeight > activeBounded.clientHeight + 1) {
        return { el: activeBounded, type: "bounded" };
      }
    }

    // 主 popup：Chrome 扩展弹窗无 body 固定高度时，实际由浏览器 frame 滚动
    return { el: document.documentElement, type: "viewport" };
  }

  // 取不同容器类型的滚动指标
  function getMetrics(a) {
    if (a.type === "viewport") {
      return {
        scrollHeight: document.documentElement.scrollHeight,
        clientHeight: window.innerHeight,
        scrollTop: window.scrollY || window.pageYOffset || 0,
      };
    }
    return {
      scrollHeight: a.el.scrollHeight,
      clientHeight: a.el.clientHeight,
      scrollTop: a.el.scrollTop,
    };
  }

  // 滚动到指定位置（区分视口型与有界型）
  function setScroll(a, y) {
    if (a.type === "viewport") {
      window.scrollTo(0, y);
    } else {
      a.el.scrollTop = y;
    }
  }

  // 编辑弹窗：原生条已按全局规则隐藏，这里同时不显示 JS 条
  // → 弹窗内「看不到滚动条但仍可滚轮/触摸滚动」
  function editModalIsOpen() {
    const m = document.getElementById("editModal");
    return !!(m && m.classList.contains("show"));
  }

  function update() {
    if (editModalIsOpen()) {
      bar.classList.remove("visible");
      bar.classList.remove("tip-visible");
      thumb.style.height = "0px";
      return;
    }
    active = getActiveContainer();
    // 悬浮卡片内的记录区：显示 JS 滚动条并贴到卡片右内侧
    const isTip = active.type === "bounded" && active.el && active.el.id === "tooltipRecords";
    bar.classList.toggle("tip-visible", isTip);
    const m = getMetrics(active);
    const maxScroll = m.scrollHeight - m.clientHeight;
    const scrollable = maxScroll > 1;
    dlog("update:", active.type, "scrollHeight=", m.scrollHeight, "clientHeight=", m.clientHeight, "scrollTop=", m.scrollTop, "scrollable=", scrollable);
    if (!scrollable) {
      bar.classList.remove("visible");
      bar.classList.remove("tip-visible");
      thumb.style.height = "0px";
      return;
    }
    bar.classList.add("visible");

    let trackH, rect;
    if (active.type === "viewport") {
      // 视口型：轨道固定贴视口右侧
      trackH = window.innerHeight;
      bar.style.top = "0px";
      bar.style.height = trackH + "px";
      bar.style.right = "0px";
    } else {
      // 有界型：轨道跟随元素
      rect = active.el.getBoundingClientRect();
      trackH = rect.height;
      const rightGap = window.innerWidth - rect.right;
      bar.style.top = rect.top + "px";
      bar.style.height = trackH + "px";
      bar.style.right = Math.max(0, isTip
        ? window.innerWidth - ((active.el.closest(".tooltip") || active.el).getBoundingClientRect().right - 9)
        : rightGap) + "px";
    }

    const ratio = m.clientHeight / m.scrollHeight;
    // thumb 高度保持在视口 45%~60% 之间，视觉上约弹窗 1/2，不会太短也不会太长
    const minThumbH = Math.round(trackH * 0.45);
    const maxThumbH = Math.round(trackH * 0.6);
    const thumbH = Math.max(minThumbH, Math.min(maxThumbH, Math.floor(trackH * ratio)));
    const scrollRatio = maxScroll > 0 ? m.scrollTop / maxScroll : 0;
    const maxThumbTop = trackH - thumbH;
    thumb.style.height = thumbH + "px";
    thumb.style.transform = "translateY(" + (scrollRatio * maxThumbTop) + "px)";
  }

  // 捕获阶段：先识别当前被滚动的有界容器
  document.addEventListener("scroll", (e) => {
    if (isBoundedScrollable(e.target)) activeBounded = e.target;
  }, true);

  // 全局捕获滚动（容器会动态切换；capture 兼容内部容器，window 兼容主 popup frame 滚动）
  document.addEventListener("scroll", update, true);
  window.addEventListener("scroll", () => {
    activeBounded = null; // 视口滚动时回到视口型
    update();
  });
  window.addEventListener("resize", update);
  window.addEventListener("load", update);
  // 初始渲染可能未完成，延迟刷新几次
  setTimeout(update, 200);
  setTimeout(update, 500);
  setTimeout(update, 1000);

  // 拖拽 thumb 滚动
  let dragging = false, startY = 0, startScrollTop = 0;
  thumb.addEventListener("mousedown", (e) => {
    dragging = true;
    startY = e.clientY;
    startScrollTop = getMetrics(active).scrollTop;
    bar.classList.add("dragging");
    e.preventDefault();
    e.stopPropagation();
  });
  document.addEventListener("mousemove", (e) => {
    if (!dragging || !active) return;
    const trackH = bar.clientHeight;
    const thumbH = thumb.offsetHeight;
    const maxThumbTop = trackH - thumbH;
    const maxScroll = getMetrics(active).scrollHeight - getMetrics(active).clientHeight;
    if (maxThumbTop <= 0) return;
    const deltaRatio = (e.clientY - startY) / maxThumbTop;
    setScroll(active, startScrollTop + deltaRatio * maxScroll);
  });
  document.addEventListener("mouseup", () => {
    dragging = false;
    bar.classList.remove("dragging");
  });

  // 点击轨道跳转
  bar.addEventListener("click", (e) => {
    if (e.target === thumb || !active) return;
    const rect = bar.getBoundingClientRect();
    const clickY = e.clientY - rect.top;
    const thumbH = thumb.offsetHeight;
    const maxThumbTop = bar.clientHeight - thumbH;
    const m = getMetrics(active);
    const maxScroll = m.scrollHeight - m.clientHeight;
    if (maxThumbTop <= 0) return;
    const ratio = (clickY - thumbH / 2) / maxThumbTop;
    setScroll(active, ratio * maxScroll);
  });

  // 内容高度变化时刷新（ResizeObserver 比 MutationObserver 更可靠）
  let debounceTimer = null;
  const scheduleUpdate = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(update, 120);
  };
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(scheduleUpdate);
    ro.observe(document.body);
    const sidebar = document.getElementById("sidebarPanel");
    const tagModal = document.getElementById("tagModal");
    const reminderModal = document.getElementById("reminderModal");
    if (sidebar) ro.observe(sidebar);
    if (tagModal) ro.observe(tagModal);
    if (reminderModal) ro.observe(reminderModal);
    BOUNDED_SCROLLABLE_IDS.forEach(id => {
      const el = document.getElementById(id);
      if (el) ro.observe(el);
    });
  } else {
    const mo = new MutationObserver(scheduleUpdate);
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  }

  // 侧边栏/弹窗打开动画结束后再刷新一次
  const sidebar = document.getElementById("sidebarPanel");
  const tagModal = document.getElementById("tagModal");
  const reminderModal = document.getElementById("reminderModal");
  if (sidebar) sidebar.addEventListener("transitionend", update);
  if (tagModal) tagModal.addEventListener("transitionend", update);
  if (reminderModal) reminderModal.addEventListener("transitionend", update);

  // 暴露给主题切换等外部调用
  window.updateCustomScrollbar = update;

  update();
}

initCustomScrollbar();

// ==================== 原生 select → 自定义下拉 ====================
// 原生 select 的箭头由系统绘制，颜色/圆角跟不了主题，各页样式也不统一。
// 这里统一换成与「主题下拉」同款：隐藏的 <select> 仍是唯一数据源
//（读 .value / 听 change 的代码一行都不用改），旁边渲染触发器 + 菜单。
const DD_CHEVRON =
  '<svg class="theme-chevron" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';

// 同一时刻只允许一个下拉展开：打开任何一个，先把其余的（自定义下拉 / 主题 / 语言 / 默认首页）都关掉，
// 否则两个菜单会叠在一起（用户截图反馈过）。
function closeOtherDropdowns(except) {
  document.querySelectorAll(".dd.open, .theme-dropdown.open").forEach((el) => {
    if (el !== except) el.classList.remove("open");
  });
}

function upgradeSelect(sel) {
  if (!sel || sel.dataset.ddReady === "1") return;
  sel.dataset.ddReady = "1";

  const wrap = document.createElement("span");
  wrap.className = "dd";
  if (sel.classList.contains("meal-type-select")) wrap.classList.add("dd-meal");
  if (sel.classList.contains("custom-unit")) wrap.classList.add("dd-unit");

  // 动态模板把尺寸写在 select 的内联样式里（flex:1 / min-width / padding）：
  // 尺寸搬给 wrapper，padding 丢掉（触发器自己控制内边距）
  const inline = (sel.getAttribute("style") || "").trim();
  if (inline) {
    const sizing = inline
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s && !/^padding/i.test(s))
      .join("; ");
    if (sizing) wrap.setAttribute("style", sizing);
    sel.removeAttribute("style");
  }

  sel.classList.add("dd-native");
  sel.tabIndex = -1;
  sel.setAttribute("aria-hidden", "true");

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "dd-trigger";
  btn.innerHTML = '<span class="dd-label"></span>' + DD_CHEVRON;

  const menu = document.createElement("div");
  menu.className = "dd-menu";
  menu.setAttribute("role", "listbox");

  const labelEl = btn.querySelector(".dd-label");

  function syncLabel() {
    const opt = sel.options[sel.selectedIndex];
    labelEl.textContent = opt ? opt.textContent.trim() : "";
    btn.title = labelEl.textContent;
  }

  function renderMenu() {
    menu.innerHTML = "";
    Array.from(sel.options).forEach((opt) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "dd-item" + (opt.selected ? " active" : "");
      item.setAttribute("role", "option");
      item.textContent = opt.textContent.trim();
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        const changed = sel.value !== opt.value;
        sel.value = opt.value; // 走下面的 setter，标签自动同步
        if (changed) sel.dispatchEvent(new Event("change", { bubbles: true }));
        wrap.classList.remove("open");
      });
      menu.appendChild(item);
    });
  }

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = !wrap.classList.contains("open");
    closeOtherDropdowns(wrap);
    wrap.classList.toggle("open", willOpen);
    if (willOpen) renderMenu();
  });

  // 程序里 sel.value = x（按时间自动选餐次、恢复已存间隔等）时标签也要跟着变
  const valueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  if (valueDesc && valueDesc.get && valueDesc.set) {
    Object.defineProperty(sel, "value", {
      configurable: true,
      get() { return valueDesc.get.call(sel); },
      set(v) { valueDesc.set.call(sel, v); syncLabel(); },
    });
  }

  sel.parentNode.insertBefore(wrap, sel);
  wrap.appendChild(sel);
  wrap.appendChild(btn);
  wrap.appendChild(menu);

  sel.__ddSync = syncLabel; // 语言切换后重读 <option> 文案
  syncLabel();
  renderMenu();
}

function upgradeSelects(root) {
  (root || document).querySelectorAll("select:not([data-dd-ready])").forEach(upgradeSelect);
}

// 语言切换会改 <option> 文案，触发器上的标签要重读一次
function syncSelectLabels() {
  document.querySelectorAll("select[data-dd-ready]").forEach((sel) => {
    if (typeof sel.__ddSync === "function") sel.__ddSync();
  });
}

// 点外面 / Esc 关掉（只注册一次）
document.addEventListener("click", (e) => {
  document.querySelectorAll(".dd.open").forEach((d) => {
    if (!d.contains(e.target)) d.classList.remove("open");
  });
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeOtherDropdowns();
});

upgradeSelects(); // 静态的三个：餐次 / 提醒间隔 / 自定义单位

// 绑定主题切换事件（自定义下拉框）
const themeDropdownEl = document.getElementById("themeDropdown");
const themeTriggerEl = document.getElementById("themeTrigger");
if (themeTriggerEl && themeDropdownEl) {
  themeTriggerEl.addEventListener("click", (e) => {
    e.stopPropagation();
    closeOtherDropdowns(themeDropdownEl);
    themeDropdownEl.classList.toggle("open");
  });
  document.addEventListener("click", (e) => {
    if (!themeDropdownEl.contains(e.target)) {
      themeDropdownEl.classList.remove("open");
    }
  });
}

// 绑定「我的主题」下拉（与预设下拉同一节，但列表独立，避免在 38 项里翻找）
const customDropdownEl = document.getElementById("customThemeDropdown");
const customTriggerEl = document.getElementById("customThemeTrigger");
if (customTriggerEl && customDropdownEl) {
  customTriggerEl.addEventListener("click", (e) => {
    e.stopPropagation();
    closeOtherDropdowns(customDropdownEl);
    customDropdownEl.classList.toggle("open");
  });
  document.addEventListener("click", (e) => {
    if (!customDropdownEl.contains(e.target)) {
      customDropdownEl.classList.remove("open");
    }
  });
}

// 绑定自定义主题编辑器
(function bindCustomThemeEditor() {
  const modal = document.getElementById("customThemeModal");
  if (!modal) return;
  const nameEl = document.getElementById("ctName");
  const closeBtn = document.getElementById("ctClose");
  const cancelBtn = document.getElementById("ctCancel");
  const saveBtn = document.getElementById("ctSave");

  if (closeBtn) closeBtn.addEventListener("click", closeCustomThemeEditor);
  if (cancelBtn) cancelBtn.addEventListener("click", closeCustomThemeEditor);
  if (saveBtn) saveBtn.addEventListener("click", saveCustomTheme);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeCustomThemeEditor();
  });
  if (nameEl) nameEl.addEventListener("input", updateCustomThemePreview);
  // 4 个取色器都是静态的，直接逐个绑定；用户一动手就不再算"预设原样"
  CT_COLOR_FIELDS.forEach(([id]) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", updateCustomThemePreview);
  });
  // 适配浏览器主题：点一下直接进取色（每次都能重取），取完立刻生成整套。
  // 取色必须在点击手势里同步调用，否则浏览器拒绝打开取色器。
  const fitBtn = document.getElementById("ctBrowserFit");
  if (fitBtn) {
    fitBtn.addEventListener("click", () => {
      if (typeof window.EyeDropper === "function") {
        pickBrowserSeed();
      } else if (isHexColor(ctBrowserSeed)) {
        fitBrowserTheme(); // 老浏览器不支持取色器：退化成用上次记下的色
      } else {
        showToast(t("customThemePickUnsupported"));
      }
    });
  }
  // 随机配色：换一组新的 4 个锚点色，可以反复点（角标两个色保持用户自己的设置）
  const randomBtn = document.getElementById("ctRandomize");
  if (randomBtn) {
    randomBtn.addEventListener("click", () => applyEditorColors(randomThemeColors()));
  }
  // 角标色 / 角标文字色：改一次就转"手动"（原样用你选的色），点「自动」回到派生值
  const badgeInput = document.getElementById("ctBadge");
  if (badgeInput) {
    badgeInput.addEventListener("input", () => {
      ctBadgeAuto = false;
      updateCustomThemePreview();
    });
  }
  const badgeAutoBtn = document.getElementById("ctBadgeAuto");
  if (badgeAutoBtn) {
    badgeAutoBtn.addEventListener("click", () => {
      ctBadgeAuto = true;
      updateCustomThemePreview();
    });
  }
  const badgeTextInput = document.getElementById("ctBadgeText");
  if (badgeTextInput) {
    badgeTextInput.addEventListener("input", () => {
      ctBadgeTextAuto = false;
      updateCustomThemePreview();
    });
  }
  const badgeTextAutoBtn = document.getElementById("ctBadgeTextAuto");
  if (badgeTextAutoBtn) {
    badgeTextAutoBtn.addEventListener("click", () => {
      ctBadgeTextAuto = true;
      updateCustomThemePreview();
    });
  }
  // 一键修正：只按预设定律改被点名的地方（亮度分层 / 按钮副色），其余保持用户原样
  const auditFixBtn = document.getElementById("ctAuditFix");
  if (auditFixBtn) {
    auditFixBtn.addEventListener("click", () => {
      const report = auditThemeColors(currentEditorAnchors());
      if (!report.fixed) return;
      applyEditorColors(report.fixed);
    });
  }
})();



// ==================== 默认首页设置（下拉选择器） ====================
const DEFAULT_HOME_ITEMS = [
  { tab: "eat", icon: "🍽️", nameKey: "tabNameEat", moduleKey: "eatModule" },
  { tab: "drink", icon: "💧", nameKey: "tabNameDrink", moduleKey: "drinkModule" },
  { tab: "poop", icon: "💩", nameKey: "tabNamePoop", moduleKey: "poopModule" },
  { tab: "pee", icon: "🚽", nameKey: "tabNamePee", moduleKey: "peeModule" },
  { tab: "period", icon: "🩸", nameKey: "tabNamePeriod", moduleKey: "periodModule" },
  { tab: "todo", icon: "📝", nameKey: "tabNameTodo", moduleKey: "todoModule" }
];

function renderDefaultHomeOptions() {
  const menu = document.getElementById("defaultHomeMenu");
  if (!menu) return;
  menu.innerHTML = "";
  chrome.storage.local.get(["defaultTab"], (data) => {
    const def = data.defaultTab || "drink";
    DEFAULT_HOME_ITEMS.forEach((item) => {
      const el = document.createElement("div");
      el.className = "theme-item" + (item.tab === def ? " active" : "");
      el.dataset.tab = item.tab;
      el.title = t(item.moduleKey);
      el.innerHTML =
        '<span class="theme-dot">' + item.icon + "</span>" +
        '<span class="theme-label">' + t(item.nameKey) + "</span>";
      el.onclick = () => selectDefaultHome(item.tab);
      menu.appendChild(el);
    });
  });
}

function updateDefaultHomeTrigger() {
  const swatch = document.getElementById("defaultHomeSwatch");
  const current = document.getElementById("defaultHomeCurrent");
  if (!swatch || !current) return;
  chrome.storage.local.get(["defaultTab"], (data) => {
    const def = data.defaultTab || "drink";
    const item = DEFAULT_HOME_ITEMS.find((x) => x.tab === def) || DEFAULT_HOME_ITEMS[0];
    swatch.textContent = item.icon;
    current.textContent = t(item.nameKey);
  });
}

function openDefaultHomeDropdown() {
  const dd = document.getElementById("defaultHomeDropdown");
  if (!dd) return;
  renderDefaultHomeOptions();
  closeOtherDropdowns(dd);
  dd.classList.add("open");
  setTimeout(() => document.addEventListener("click", closeDefaultHomeOutside), 0);
}

function closeDefaultHomeDropdown() {
  const dd = document.getElementById("defaultHomeDropdown");
  if (dd) dd.classList.remove("open");
  document.removeEventListener("click", closeDefaultHomeOutside);
}

function closeDefaultHomeOutside(e) {
  const dd = document.getElementById("defaultHomeDropdown");
  if (dd && !dd.contains(e.target)) closeDefaultHomeDropdown();
}

function selectDefaultHome(tab) {
  chrome.storage.local.set({ defaultTab: tab }, () => {
    renderDefaultHomeOptions();
    updateDefaultHomeTrigger();
    closeDefaultHomeDropdown();
    const tabNames = { eat: t("tabNameEat"), drink: t("tabNameDrink"), poop: t("tabNamePoop"), pee: t("tabNamePee"), period: t("tabNamePeriod") };
    showToast(t("toastDefaultPage", { page: tabNames[tab] }));
    if (typeof switchTab === "function") switchTab(tab, true);
  });
}

function loadDefaultTab(callback) {
  updateDefaultHomeTrigger();
  renderDefaultHomeOptions();
  const trigger = document.getElementById("defaultHomeTrigger");
  if (trigger) {
    trigger.onclick = (e) => {
      e.stopPropagation();
      const dd = document.getElementById("defaultHomeDropdown");
      if (dd && dd.classList.contains("open")) closeDefaultHomeDropdown();
      else openDefaultHomeDropdown();
    };
  }
  chrome.storage.local.get(["defaultTab"], (data) => {
    if (callback) callback(data.defaultTab || "drink");
  });
}

// 页面加载时恢复默认首页选中态
loadDefaultTab();

// ==================== 功能开关侧边栏 ====================
const sidebarToggleBtn = document.getElementById("sidebarToggleBtn");
const sidebarOverlay = document.getElementById("sidebarOverlay");
const sidebarPanel = document.getElementById("sidebarPanel");
const sidebarCloseBtn = document.getElementById("sidebarCloseBtn");

function openSidebar() {
  sidebarPanel.classList.add("open");
  sidebarOverlay.classList.add("show");
}
function closeSidebar() {
  sidebarPanel.classList.remove("open");
  sidebarOverlay.classList.remove("show");
}

sidebarToggleBtn.addEventListener("click", openSidebar);
sidebarCloseBtn.addEventListener("click", closeSidebar);
sidebarOverlay.addEventListener("click", closeSidebar);

// ==================== 按模块控制是否显示打卡时刻 ====================
// 默认全开；某模块关闭后，今日列表 / 日历悬停 / 编辑弹窗与表单都不显示时刻，
// 但记录中的 time 仍照常保存（补打卡或编辑时按当前时间或原时间兜底）。
const TIME_DISPLAY_MODULES = ["eat", "drink", "poop", "pee"];
let timeDisplayStates = { eat: true, drink: true, poop: true, pee: true };
function isTimeShown(moduleKey) {
  return timeDisplayStates[moduleKey] !== false;
}
// 复用现有 i18n 模板去掉时间部分，避免每种语言各写一份「第N次」
function recordLabelWithoutTime(moduleKey, params) {
  return t(moduleKey + "Record", Object.assign({}, params, { time: "" }))
    .replace(/[\s·•:：\-–]+$/, "")
    .trim();
}
function loadTimeDisplayStates() {
  chrome.storage.local.get(["timeDisplayStates"], (data) => {
    const saved = data.timeDisplayStates || {};
    TIME_DISPLAY_MODULES.forEach((k) => {
      timeDisplayStates[k] = saved[k] !== false;
      const el = document.getElementById("sbTime" + k.charAt(0).toUpperCase() + k.slice(1));
      if (el) el.checked = isTimeShown(k);
    });
    refreshTimeDisplayViews();
  });
}
function refreshTimeDisplayViews() {
  updateMealRecords();
  updatePoopTodayStatus();
  updatePeeTodayStatus();
}

// 功能模块映射
const moduleMap = {
  eat:   { page: "pageEat", nav: "navEat", switch: "sbEat" },
  drink: { page: "pageDrink", nav: "navDrink", switch: "sbDrink" },
  poop:  { page: "pagePoop", nav: "navPoop", switch: "sbPoop" },
  pee:   { page: "pagePee", nav: "navPee", switch: "sbPee" },
  period:{ page: "pagePeriod", nav: "navPeriod", switch: "sbPeriod" },
  todo:  { page: "pageTodo", nav: "navTodo", switch: "sbTodo" }
};

function applyModuleVisibility() {
  Object.keys(moduleMap).forEach(key => {
    const m = moduleMap[key];
    const isOn = document.getElementById(m.switch).checked;
    const pageEl = document.getElementById(m.page);
    const navEl = document.getElementById(m.nav);
    
    if (pageEl) pageEl.classList.toggle("hidden-module", !isOn);
    if (navEl) navEl.classList.toggle("hidden-module", !isOn);
  });
  
  // 如果当前 tab 被隐藏了，切换到第一个可见的 tab
  if (moduleMap[currentTab] && document.getElementById(moduleMap[currentTab].page)?.classList.contains("hidden-module")) {
    const visibleTab = Object.keys(moduleMap).find(k => 
      document.getElementById(moduleMap[k].switch).checked
    );
    if (visibleTab) switchTab(visibleTab);
  }
}

// 侧边栏分组折叠：纯箭头在标题左侧，默认全展开，状态仅当前会话内保存
const sidebarGroupsCollapsed = {};
function applySidebarGroups() {
  document.querySelectorAll(".sidebar-group-toggle").forEach(btn => {
    const group = document.getElementById(btn.dataset.group);
    const collapsed = !!sidebarGroupsCollapsed[btn.dataset.group];
    if (group) group.classList.toggle("collapsed", collapsed);
    btn.setAttribute("aria-expanded", collapsed ? "false" : "true");
  });
}
function initSidebarGroups() {
  document.querySelectorAll(".sidebar-group-toggle").forEach(btn => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.group;
      sidebarGroupsCollapsed[key] = !sidebarGroupsCollapsed[key];
      applySidebarGroups();
    });
  });
}

// ==================== 侧栏模块拖拽排序 ====================
// 顺序存 moduleOrder；侧栏 6 行与底部导航 6 个圆点共用同一顺序
const MODULE_ORDER_DEFAULT = ["eat", "drink", "poop", "pee", "period", "todo"];
let moduleOrder = MODULE_ORDER_DEFAULT.slice();

function sanitizeModuleOrder(order) {
  const arr = (Array.isArray(order) ? order : []).filter((k) => MODULE_ORDER_DEFAULT.includes(k));
  MODULE_ORDER_DEFAULT.forEach((k) => { if (!arr.includes(k)) arr.push(k); });
  return arr;
}

function applyModuleOrder(order) {
  moduleOrder = sanitizeModuleOrder(order);
  const list = document.getElementById("moduleList");
  if (list) {
    moduleOrder.forEach((key) => {
      const row = list.querySelector(`.sidebar-item[data-module="${key}"]`);
      if (row) list.appendChild(row); // 移动已有节点，保留开关与拖拽监听
    });
  }
  const nav = document.querySelector(".bottom-nav");
  if (nav) {
    moduleOrder.forEach((key) => {
      const dot = nav.querySelector(`.nav-dot[data-module="${key}"]`);
      if (dot) nav.appendChild(dot);
    });
  }
  // 默认首页下拉选项顺序跟着排
  if (Array.isArray(DEFAULT_HOME_ITEMS)) {
    DEFAULT_HOME_ITEMS.sort((a, b) => moduleOrder.indexOf(a.tab) - moduleOrder.indexOf(b.tab));
    if (typeof renderDefaultHomeOptions === "function") renderDefaultHomeOptions();
  }
}

function saveModuleOrder() {
  const list = document.getElementById("moduleList");
  if (!list) return;
  const order = [...list.querySelectorAll(".sidebar-item[data-module]")].map((el) => el.dataset.module);
  applyModuleOrder(order);
  chrome.storage.local.set({ moduleOrder });
}

function loadModuleOrder() {
  chrome.storage.local.get(["moduleOrder"], (data) => {
    applyModuleOrder(data.moduleOrder || MODULE_ORDER_DEFAULT);
    initModuleDrag();
  });
}

function initModuleDrag() {
  const list = document.getElementById("moduleList");
  if (!list || list.dataset.dragReady === "1") return;
  list.dataset.dragReady = "1";

  let drag = null; // { row, ghost, grabOffsetY, pointerId, moved }

  function onPointerMove(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.preventDefault();
    drag.moved = true;
    drag.ghost.style.top = (e.clientY - drag.grabOffsetY) + "px";
    // 指针越过其它行的中线就把它换位
    const rows = [...list.querySelectorAll(".sidebar-item[data-module]")].filter((el) => el !== drag.row);
    let beforeEl = null;
    for (const el of rows) {
      const r = el.getBoundingClientRect();
      if (e.clientY < r.top + r.height / 2) { beforeEl = el; break; }
    }
    if (beforeEl) {
      if (drag.row.nextElementSibling !== beforeEl) list.insertBefore(drag.row, beforeEl);
    } else if (list.lastElementChild !== drag.row) {
      list.appendChild(drag.row);
    }
    // 贴近侧栏上下缘时自动滚动
    const panel = document.getElementById("sidebarPanel");
    if (panel) {
      const pr = panel.getBoundingClientRect();
      if (e.clientY < pr.top + 36) panel.scrollTop -= 10;
      else if (e.clientY > pr.bottom - 36) panel.scrollTop += 10;
    }
  }

  function onPointerUp(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const d = drag;
    drag = null;
    document.removeEventListener("pointermove", onPointerMove, true);
    document.removeEventListener("pointerup", onPointerUp, true);
    document.removeEventListener("pointercancel", onPointerUp, true);
    d.ghost.remove();
    d.row.classList.remove("dragging-source");
    document.body.classList.remove("module-dragging");
    if (d.moved) saveModuleOrder();
  }

  function beginDrag(e, row, pointerId) {
    const rect = row.getBoundingClientRect();
    const ghost = row.cloneNode(true);
    ghost.classList.add("module-drag-ghost");
    ghost.style.left = rect.left + "px";
    ghost.style.top = rect.top + "px";
    ghost.style.width = rect.width + "px";
    ghost.style.height = rect.height + "px";
    document.body.appendChild(ghost);
    row.classList.add("dragging-source");
    document.body.classList.add("module-dragging");
    drag = { row, ghost, grabOffsetY: e.clientY - rect.top, pointerId, moved: false };
    document.addEventListener("pointermove", onPointerMove, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("pointercancel", onPointerUp, true);
  }

  list.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || drag) return;
    if (e.target.closest(".sb-toggle, input, label, button")) return; // 开关不参与拖拽
    const row = e.target.closest(".sidebar-item[data-module]");
    if (!row) return;
    const startY = e.clientY;
    const pointerId = e.pointerId;
    // 移动超过 5px 才开始拖，避免轻点就触发
    const disarm = (ev) => {
      if (ev.pointerId !== pointerId) return;
      document.removeEventListener("pointermove", arm, true);
      document.removeEventListener("pointerup", disarm, true);
      document.removeEventListener("pointercancel", disarm, true);
    };
    const arm = (ev) => {
      if (ev.pointerId !== pointerId) return;
      if (Math.abs(ev.clientY - startY) < 5) return;
      disarm(ev);
      beginDrag(ev, row, pointerId);
    };
    document.addEventListener("pointermove", arm, true);
    document.addEventListener("pointerup", disarm, true);
    document.addEventListener("pointercancel", disarm, true);
  });

  // 键盘替代：聚焦某行后 Alt + ↑/↓ 上下移动
  list.addEventListener("keydown", (e) => {
    if (!(e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown"))) return;
    const row = e.target.closest(".sidebar-item[data-module]");
    if (!row) return;
    e.preventDefault();
    const sib = e.key === "ArrowUp" ? row.previousElementSibling : row.nextElementSibling;
    if (!sib) return;
    if (e.key === "ArrowUp") list.insertBefore(row, sib);
    else list.insertBefore(sib, row);
    row.focus();
    saveModuleOrder();
  });
}

// 加载保存的状态
function loadModuleStates() {
  chrome.storage.local.get(["moduleStates"], (data) => {
    const states = data.moduleStates || { eat: true, drink: true, poop: true, pee: true, period: true, todo: true };
    ["eat","drink","poop","pee","period","todo"].forEach(key => {
      document.getElementById(moduleMap[key].switch).checked = !!states[key];
    });
    applyModuleVisibility();
  });
}

// 监听开关变化
["eat","drink","poop","pee","period","todo"].forEach(key => {
  document.getElementById(moduleMap[key].switch).addEventListener("change", () => {
    const states = {};
    ["eat","drink","poop","pee","period","todo"].forEach(k => { 
      states[k] = document.getElementById(moduleMap[k].switch).checked; 
    });
    chrome.storage.local.set({ moduleStates: states }, () => {
      applyModuleVisibility();
      const _modNames = { eat: t("eatModule"), drink: t("drinkModule"), poop: t("poopModule"), pee: t("peeModule"), period: t("periodModule"), todo: t("todoModule") }; showToast(document.getElementById(moduleMap[key].switch).checked ? t("moduleShown", { name: _modNames[key] }) : t("moduleHidden", { name: _modNames[key] }));
    });
  });
});

// 时间显示开关：按模块独立持久化 + 即时刷新
TIME_DISPLAY_MODULES.forEach((key) => {
  const el = document.getElementById("sbTime" + key.charAt(0).toUpperCase() + key.slice(1));
  if (!el) return;
  el.addEventListener("change", () => {
    timeDisplayStates[key] = el.checked;
    chrome.storage.local.set({ timeDisplayStates: Object.assign({}, timeDisplayStates) }, () => {
      const names = { eat: t("eatModule"), drink: t("drinkModule"), poop: t("poopModule"), pee: t("peeModule") };
      showToast(t(el.checked ? "timeShown" : "timeHidden", { name: names[key] }));
      refreshTimeDisplayViews();
    });
  });
});

// ==================== 待 - 待办事项 ====================
// 数据结构：todoRecords = { "YYYY-MM-DD": [ { id, text, done, createdAt, doneAt } ] }
let todoYear = new Date().getFullYear();
let todoMonth = new Date().getMonth();
let todoSelectedDate = getToday();

function todoDateStr(y, m, d) {
  return `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function renderTodoCalendar() {
  const daysEl = document.getElementById("todoCalendarDays");
  const titleEl = document.getElementById("todoCalendarTitle");
  if (!daysEl) return;
  const startWeekday = safeGetDay(todoYear, todoMonth, 1);
  const daysInMonth = new Date(todoYear, todoMonth + 1, 0).getDate();
  daysEl.innerHTML = "";
  for (let i = 0; i < startWeekday; i++) {
    const emptyCell = document.createElement("div");
    emptyCell.className = "day-cell empty";
    daysEl.appendChild(emptyCell);
  }
  const today = getToday();
  for (let day = 1; day <= daysInMonth; day++) {
    const cell = document.createElement("div");
    const dateStr = todoDateStr(todoYear, todoMonth, day);
    cell.textContent = day;
    cell.className = "day-cell";
    cell.dataset.date = dateStr;
    if (dateStr === today) cell.classList.add("today");
    if (dateStr === todoSelectedDate) cell.classList.add("selected");
    daysEl.appendChild(cell);
  }
  if (titleEl) titleEl.textContent = t("yearMonth", { y: todoYear, m: todoMonth + 1 });

  chrome.storage.local.get(["todoRecords"], (data) => {
    const records = data.todoRecords || {};
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = todoDateStr(todoYear, todoMonth, day);
      const cell = daysEl.querySelector(`.day-cell[data-date="${dateStr}"]`);
      if (!cell) continue;
      const items = records[dateStr] || [];
      if (items.length) {
        cell.classList.add("has-todo");
        if (items.every((it) => it.done)) cell.classList.add("todo-done");
      }
      cell.addEventListener("mouseenter", (e) => showTodoTooltip(e, dateStr));
      cell.addEventListener("mouseleave", hideTodoTooltip);
      cell.addEventListener("click", () => {
        todoSelectedDate = dateStr;
        hideTodoTooltipNow();
        renderTodoCalendar();
        renderTodoList();
      });
    }
  });
}

// 悬浮卡片：显示当天待办（已完成 + 未完成）
let todoTooltipTimeout = null;
const TODO_TOOLTIP_MAX = 8;

function refreshTooltipScrollbar() {
  if (typeof window.updateCustomScrollbar === "function") window.updateCustomScrollbar();
}

function renderTodoTooltipBody(dateStr, records) {
  const recordsEl = document.getElementById("tooltipRecords");
  const countEl = document.getElementById("tooltipCount");
  const dateEl = document.getElementById("tooltipDate");
  if (!recordsEl) return;
  if (dateEl) dateEl.textContent = formatDateDisplay(dateStr);
  const items = (records || {})[dateStr] || [];
  if (countEl) {
    countEl.textContent = "\uD83D\uDCDD " + items.length + t("itemCount");
    countEl.classList.remove("pee-count", "eat-count");
    countEl.classList.add("todo-count");
  }
  if (!items.length) {
    recordsEl.innerHTML = '<div class="tooltip-empty">' + t("todoEmpty") + "</div>";
    return;
  }
  const shown = items.slice(0, TODO_TOOLTIP_MAX);
  const checkSvg = '<svg viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5l5 5L20 7"/></svg>';
  recordsEl.innerHTML = shown.map((it) => `
    <div class="tooltip-record todo-tooltip-record${it.done ? " done" : ""}">
      <span class="todo-tooltip-mark ${it.done ? "todo-mark-done" : "todo-mark-pending"}">${it.done ? checkSvg : ""}</span>
      <span class="todo-tooltip-text">${escapeHtml(it.text || "")}</span>
    </div>
  `).join("") + (items.length > TODO_TOOLTIP_MAX
    ? `<div class="tooltip-empty">${t("todoMore", { n: items.length - TODO_TOOLTIP_MAX })}</div>`
    : "");
}

function showTodoTooltip(e, dateStr) {
  clearTimeout(todoTooltipTimeout);
  clearTimeout(tooltipHideTimeout);
  todoTooltipTimeout = setTimeout(() => {
    chrome.storage.local.get(["todoRecords"], (data) => {
      const records = data.todoRecords || {};
      renderTodoTooltipBody(dateStr, records);
      positionTooltip(e);
      activeTooltipDate = dateStr;
      activeTooltipType = "todo";
      const tip = document.getElementById("tooltip");
      if (tip) {
        tip.classList.add("tip-todo");
        tip.classList.add("show");
      }
      refreshTooltipScrollbar();
    });
  }, 100);
}

// 立即收起待办悬浮卡片（选中日期、切月时用，避免卡片残留遮挡日历）
function hideTodoTooltipNow() {
  clearTimeout(todoTooltipTimeout);
  clearTimeout(tooltipHideTimeout);
  const tip = document.getElementById("tooltip");
  if (tip) tip.classList.remove("show");
}

function hideTodoTooltip(e) {
  clearTimeout(todoTooltipTimeout);
  if (e && tooltipEl && tooltipEl.contains(e.relatedTarget)) return;
  tooltipHideTimeout = setTimeout(() => {
    const tip = document.getElementById("tooltip");
    if (tip) tip.classList.remove("show");
  }, 200);
}

function renderTodoList() {
  const listEl = document.getElementById("todoList");
  if (!listEl) return;
  // 重渲染前记住焦点，重渲染后还原，键盘操作不会因为列表刷新而失焦
  const activeEl = document.activeElement;
  let focusId = null, focusKind = null;
  if (activeEl && activeEl.closest) {
    const owner = activeEl.closest(".todo-item");
    if (owner) {
      focusId = owner.dataset.id;
      if (activeEl.classList.contains("todo-check")) focusKind = "todo-check";
      else if (activeEl.classList.contains("todo-text")) focusKind = "todo-text";
    }
  }
  const dateEl = document.getElementById("todoSelectedDate");
  if (dateEl) dateEl.textContent = formatDateDisplay(todoSelectedDate);
  chrome.storage.local.get(["todoRecords"], (data) => {
    const records = data.todoRecords || {};
    const items = records[todoSelectedDate] || [];
    const done = items.filter((it) => it.done).length;
    const progEl = document.getElementById("todoProgressText");
    if (progEl) progEl.textContent = t("todoProgress", { done, total: items.length });
    const fillEl = document.getElementById("todoProgressFill");
    if (fillEl) fillEl.style.width = items.length ? Math.round((done / items.length) * 100) + "%" : "0%";
    if (!items.length) {
      listEl.innerHTML = `<div class="todo-empty">${t("todoEmpty")}</div>`;
      return;
    }
    listEl.innerHTML = items.map((it) => `
      <div class="todo-item${it.done ? " done" : ""}" data-id="${it.id}">
        <button type="button" class="todo-check" data-id="${it.id}" aria-label="${t("todoToggle")}" aria-pressed="${it.done ? "true" : "false"}">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5l5 5L20 7"/></svg>
        </button>
        <span class="todo-text" data-id="${it.id}" role="button" tabindex="0" aria-pressed="${it.done ? "true" : "false"}"><span class="todo-text-inner">${escapeHtml(it.text || "")}</span></span>
        <button type="button" class="todo-del" data-id="${it.id}" aria-label="${t("deleteTitle")}">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>
        </button>
      </div>
    `).join("");
    if (focusId && focusKind) {
      const restore = listEl.querySelector(`[data-id="${focusId}"].${focusKind}`);
      if (restore && restore.focus) restore.focus();
    }
  });
}

// 写入前显式快照旧值：撤销栈不能依赖 storage 的引用隔离
function saveTodoRecords(records, beforeRecords) {
  if (beforeRecords !== undefined) pushUndo("todoRecords", beforeRecords, records);
  persistRecords("todoRecords", records, () => {
    renderTodoCalendar();
    renderTodoList();
    // 悬浮卡片正开着时同步刷新，保证完成状态实时
    const tip = document.getElementById("tooltip");
    if (tip && tip.classList.contains("show") && activeTooltipType === "todo" && activeTooltipDate) {
      chrome.storage.local.get(["todoRecords"], (d) => renderTodoTooltipBody(activeTooltipDate, d.todoRecords || {}));
    }
  }, { skipUndo: true });
}
function snapshotTodoRecords(records) {
  try { return JSON.parse(JSON.stringify(records || {})); } catch (e) { return {}; }
}

function addTodoItem() {
  const input = document.getElementById("todoAddInput");
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  chrome.storage.local.get(["todoRecords"], (data) => {
    const records = data.todoRecords || {};
    const before = snapshotTodoRecords(records);
    if (!records[todoSelectedDate]) records[todoSelectedDate] = [];
    records[todoSelectedDate].push({
      id: "todo_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      text,
      done: false,
      createdAt: Date.now()
    });
    input.value = "";
    saveTodoRecords(records, before);
  });
}

function toggleTodoItem(id) {
  chrome.storage.local.get(["todoRecords"], (data) => {
    const records = data.todoRecords || {};
    const before = snapshotTodoRecords(records);
    const items = records[todoSelectedDate] || [];
    const item = items.find((it) => it.id === id);
    if (!item) return;
    item.done = !item.done;
    item.doneAt = item.done ? Date.now() : undefined;
    records[todoSelectedDate] = items;
    saveTodoRecords(records, before);
  });
}

function deleteTodoItem(id) {
  chrome.storage.local.get(["todoRecords"], (data) => {
    const records = data.todoRecords || {};
    const before = snapshotTodoRecords(records);
    const items = records[todoSelectedDate] || [];
    const next = items.filter((it) => it.id !== id);
    if (next.length) records[todoSelectedDate] = next;
    else delete records[todoSelectedDate];
    saveTodoRecords(records, before);
    showToast(t("toastDeleteSuccess"), undoToastOpts());
  });
}

function initTodoPage() {
  const addBtn = document.getElementById("todoAddBtn");
  const addInput = document.getElementById("todoAddInput");
  const listEl = document.getElementById("todoList");
  const prevBtn = document.getElementById("todoPrevMonth");
  const nextBtn = document.getElementById("todoNextMonth");
  if (addBtn) addBtn.addEventListener("click", addTodoItem);
  if (addInput) {
    addInput.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      e.stopPropagation();
      addTodoItem();
    });
  }
  if (listEl) {
    // 勾选框、文字、整行点击都能切换完成；删除按钮除外
    listEl.addEventListener("click", (e) => {
      const delBtn = e.target.closest(".todo-del");
      if (delBtn) {
        e.stopPropagation();
        deleteTodoItem(delBtn.dataset.id);
        return;
      }
      const itemEl = e.target.closest(".todo-item");
      if (itemEl) {
        e.stopPropagation();
        toggleTodoItem(itemEl.dataset.id);
      }
    });
    // 文字可聚焦后用 Enter / 空格切换
    listEl.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const textEl = e.target.closest(".todo-text");
      if (!textEl) return;
      e.preventDefault();
      e.stopPropagation();
      toggleTodoItem(textEl.dataset.id);
    });
  }
  if (prevBtn) {
    prevBtn.addEventListener("click", () => {
      todoMonth--;
      if (todoMonth < 0) { todoMonth = 11; todoYear--; }
      renderTodoCalendar();
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener("click", () => {
      todoMonth++;
      if (todoMonth > 11) { todoMonth = 0; todoYear++; }
      renderTodoCalendar();
    });
  }
}

// ==================== 初始化 ====================
document.getElementById("navEat").addEventListener("click", () => switchTab("eat"));
document.getElementById("navDrink").addEventListener("click", () => switchTab("drink"));
document.getElementById("navPoop").addEventListener("click", () => switchTab("poop"));
document.getElementById("navPee").addEventListener("click", () => switchTab("pee"));
document.getElementById("navPeriod").addEventListener("click", () => switchTab("period"));
document.getElementById("navTodo").addEventListener("click", () => switchTab("todo"));

// 事件委托：今日记录列表（只绑定一次，避免每次渲染都绑定）
(function () {
  // 排便记录列表
  const poopList = document.getElementById("poopRecordsList");
  if (poopList) {
    poopList.addEventListener("click", (e) => {
      const editBtn = e.target.closest(".edit-poop-record");
      if (editBtn) {
        e.stopPropagation();
        const today = getToday();
        chrome.storage.local.get(["poopRecords"], (data) => {
          const records = data.poopRecords || {};
          showPoopEditModal(today, records[today] || []);
        });
        return;
      }
      const delBtn = e.target.closest(".delete-poop-record");
      if (delBtn) {
        e.stopPropagation();
        deletePoopRecord(parseInt(delBtn.dataset.index), getToday());
      }
    });
  }

  // 排尿记录列表
  const peeList = document.getElementById("peeRecordsList");
  if (peeList) {
    peeList.addEventListener("click", (e) => {
      const editBtn = e.target.closest(".edit-pee-record");
      if (editBtn) {
        e.stopPropagation();
        const today = getToday();
        chrome.storage.local.get(["peeRecords"], (data) => {
          const records = data.peeRecords || {};
          showPeeEditModal(today, records[today] || []);
        });
        return;
      }
      const delBtn = e.target.closest(".delete-pee-record");
      if (delBtn) {
        e.stopPropagation();
        deletePeeRecord(parseInt(delBtn.dataset.index), getToday());
      }
    });
  }

  // 饮食记录列表
  const mealList = document.getElementById("mealRecordsList");
  if (mealList) {
    mealList.addEventListener("click", (e) => {
      const editBtn = e.target.closest(".edit-meal");
      if (editBtn) {
        e.stopPropagation();
        const today = getToday();
        chrome.storage.local.get(["mealRecords"], (data) => {
          const records = data.mealRecords || {};
          showEatEditModal(today, records[today] || []);
        });
        return;
      }
      const delBtn = e.target.closest(".delete-meal");
      if (delBtn) {
        e.stopPropagation();
        deleteEatRecord(parseInt(delBtn.dataset.index), getToday());
      }
    });
  }
})();

// 从存储读取默认首页，若无则默认喝水
chrome.storage.local.get(["defaultTab"], (data) => {
  const defaultTab = data.defaultTab || "drink";
  restoreAllBackups(() => switchTab(defaultTab));
});

initDrinkTimer();
updateDrinkStats();
updateBadge();
loadModuleStates();
loadModuleOrder();
loadTimeDisplayStates();
loadUndoStack();
initSidebarGroups();
initTodoPage();

// 自定义标签弹窗事件
document.getElementById("tagModalClose")?.addEventListener("click", closeTagModal);
document.getElementById("tagModalCancel")?.addEventListener("click", closeTagModal);
document.getElementById("tagModalConfirm")?.addEventListener("click", confirmAddCustomTag);
document.getElementById("tagModal")?.addEventListener("click", (e) => {
  if (!e.target.closest('[data-modal-inner="1"]')) {
    closeTagModal();
  }
});

// 饮食默认时间设置弹窗事件
document.getElementById("mealDefaultTimeModalClose")?.addEventListener("click", closeMealDefaultSettingsModal);
document.getElementById("mealDefaultTimeModalCancel")?.addEventListener("click", closeMealDefaultSettingsModal);
document.getElementById("mealDefaultTimeModalConfirm")?.addEventListener("click", saveMealDefaultSettings);
document.getElementById("mealDefaultTimeModal")?.addEventListener("click", (e) => {
  // 点击遮罩背景（非内容区）时关闭
  if (!e.target.closest('[data-modal-inner="1"]')) {
    closeMealDefaultSettingsModal();
  }
});

// 语言下拉菜单渲染
function renderLangOptions() {
  const menu = document.getElementById("langMenu");
  if (!menu) return;
  menu.innerHTML = "";
  const LANGS = [
    { id: "zh", label: t("langZh") },
    { id: "en", label: t("langEn") },
    { id: "es", label: t("langEs") },
    { id: "ja", label: t("langJa") },
    { id: "ko", label: t("langKo") },
    { id: "fr", label: t("langFr") },
    { id: "ru", label: t("langRu") },
    { id: "de", label: t("langDe") },
  ];
  LANGS.forEach(l => {
    const item = document.createElement("div");
    item.className = "theme-item" + (l.id === currentLang ? " active" : "");
    item.dataset.lang = l.id;
    item.innerHTML = `<span class="theme-label"></span>`;
    item.querySelector(".theme-label").textContent = l.label;
    item.addEventListener("click", () => selectLang(l.id));
    menu.appendChild(item);
  });
}

// 角标内容选择器全局状态与函数（供 setLanguage / 语言切换时调用）
var badgeContentType = "drink_today";
function getBadgeI18nKey(val) {
  return "badgeOpt" + val.split("_").map(function(s){ return s.charAt(0).toUpperCase() + s.slice(1); }).join("");
}
function updateBadgeContentLabel() {
  var el = document.getElementById("badgeContentLabel");
  if (el) el.textContent = t(getBadgeI18nKey(badgeContentType));
}

// 选择并应用语言
function selectLang(lang) {
  setLanguage(lang);
  closeLangDropdown();
  // 刷新主题下拉选项文案（随语言切换）
  renderThemeOptions();
  renderCustomOptions();
  applyTheme(currentThemeId);
  const langName = lang === "zh" ? t("langZh")
    : lang === "ja" ? t("langJa")
    : lang === "ko" ? t("langKo")
    : lang === "es" ? t("langEs")
    : lang === "fr" ? t("langFr")
    : lang === "ru" ? t("langRu")
    : lang === "de" ? t("langDe")
    : t("langEn");
  showToast(t("toastDefaultLang", { lang: langName }));
  // 同步刷新语言下拉、角标内容标签、喝水动态状态、bristol 选择器
  renderLangOptions();
  const lt = document.getElementById("langTriggerLabel");
  if (lt) lt.textContent = t("lang" + (lang === "zh" ? "Zh" : lang === "ja" ? "Ja" : lang === "ko" ? "Ko" : lang === "es" ? "Es" : lang === "fr" ? "Fr" : lang === "ru" ? "Ru" : lang === "de" ? "De" : "En"));
  updateBadgeContentLabel();
  applyRunningUI(isRunning);
  applyNotifUI(notifToggle?.checked);
  renderBristolMainSelector();
  // 强制刷新当前 tab 的动态内容
  switchTab(currentTab, true);
  // 语言切换后即时同步刷新所有动态渲染区域（避免依赖 async init 延迟生效）
  refreshDynamicI18n();
}

// 语言切换后同步刷新所有动态渲染区域
function refreshDynamicI18n() {
  if (typeof renderMealTags === "function") renderMealTags();
  if (typeof renderFullnessSelector === "function") renderFullnessSelector();
  if (typeof renderBristolMainSelector === "function") renderBristolMainSelector();
  if (typeof renderDefaultHomeOptions === "function") renderDefaultHomeOptions();
  if (typeof updateDefaultHomeTrigger === "function") updateDefaultHomeTrigger();
  if (typeof renderPeriodBarChart === "function") renderPeriodBarChart();
  if (typeof renderPeriodCycleTable === "function") renderPeriodCycleTable();
  if (typeof renderPeeAmountSelector === "function") renderPeeAmountSelector();
  if (typeof renderPoopAmountSelector === "function") renderPoopAmountSelector();
  if (typeof renderPeeColorSelector === "function") renderPeeColorSelector();
  if (typeof renderPoopColorSelector === "function") renderPoopColorSelector();
  syncSelectLabels(); // 自定义下拉触发器的文案（餐次/间隔/单位）
  if (typeof updatePeriodToggleBtn === "function") updatePeriodToggleBtn();
  if (typeof updatePoopTodayStatus === "function") updatePoopTodayStatus();
  if (typeof updatePeeTodayStatus === "function") updatePeeTodayStatus();
  if (typeof updateDrinkCounterDisplay === "function") updateDrinkCounterDisplay();
  if (typeof updateDrinkUI === "function") updateDrinkUI();
  // 主题下拉是动态渲染的（元素上没有 data-i18n），语言变化时需要重渲染
  if (typeof renderThemeOptions === "function") renderThemeOptions();
  if (typeof renderCustomOptions === "function") renderCustomOptions();
  if (typeof updatePrimaryTrigger === "function") updatePrimaryTrigger();
  if (typeof updateCustomTriggerUI === "function") updateCustomTriggerUI();
  // 喝水页 timer/notif 状态文本（由 applyRunningUI/applyNotifUI 动态设置，不随 data-i18n 刷新）
  if (typeof isRunning !== "undefined" && typeof applyRunningUI === "function") applyRunningUI(isRunning);
  if (typeof notifToggle !== "undefined" && typeof applyNotifUI === "function") applyNotifUI(notifToggle.checked);
}

// 关闭语言下拉菜单
function closeLangDropdown() {
  const el = document.getElementById("langDropdown");
  if (el) el.classList.remove("open");
}

// 语言下拉触发
const langTrigger = document.getElementById("langTrigger");
if (langTrigger) {
  langTrigger.addEventListener("click", (e) => {
    e.stopPropagation();
    const dd = document.getElementById("langDropdown");
    if (!dd) return;
    closeOtherDropdowns(dd);
    dd.classList.toggle("open");
  });
}
// 点击外部关闭语言下拉
document.addEventListener("click", (e) => {
  if (!e.target.closest("#langDropdown")) closeLangDropdown();
});

// 页面加载时恢复语言
loadLanguage(() => {
  // 渲染语言下拉并同步触发按钮文案
  renderLangOptions();
  const lt = document.getElementById("langTriggerLabel");
  if (lt) lt.textContent = t("lang" + (currentLang === "zh" ? "Zh" : currentLang === "es" ? "Es" : currentLang === "ja" ? "Ja" : currentLang === "ko" ? "Ko" : currentLang === "fr" ? "Fr" : currentLang === "ru" ? "Ru" : currentLang === "de" ? "De" : "En"));
  applyI18n();
  // 动态渲染区域按已确定的语言重渲染一次：首次打开时它们可能与 loadTheme /
  // loadDefaultTab 抢跑，导致非中文界面出现中文文案（主题名、默认首页等）
  refreshDynamicI18n();
  // 重新应用动态状态文本，避免被 applyI18n 覆盖
  applyRunningUI(isRunning);
  applyNotifUI(notifToggle.checked);
  // 角标开关初始化
  var sbBadge = document.getElementById("sbBadge");
  if (sbBadge) {
    chrome.storage.local.get(["badgeEnabled"], function(data) {
      sbBadge.checked = (data.badgeEnabled !== false);
      updateBadge();
    });
    sbBadge.addEventListener("change", function() {
      chrome.storage.local.set({ badgeEnabled: sbBadge.checked }, function() {
        updateBadge();
      });
    });
  }
  // === 角标内容选择器 ===
  chrome.storage.local.get(["badgeContentType"], function(data) {
    badgeContentType = data.badgeContentType || "drink_today";
    updateBadgeContentLabel();
  });
  var badgeContentBtn = document.getElementById("badgeContentBtn");
  var badgeModalOverlay = document.getElementById("badgeModalOverlay");
  var badgeModalClose = document.getElementById("badgeModalClose");
  if (badgeContentBtn && badgeModalOverlay) {
    badgeContentBtn.addEventListener("click", function() {
      badgeModalOverlay.classList.remove("hidden");
      badgeModalOverlay.querySelectorAll(".badge-modal-option").forEach(function(btn) {
        btn.classList.toggle("active", btn.dataset.value === badgeContentType);
      });
    });
  }
  if (badgeModalClose && badgeModalOverlay) {
    badgeModalClose.addEventListener("click", function() {
      badgeModalOverlay.classList.add("hidden");
    });
    badgeModalOverlay.addEventListener("click", function(e) {
      if (e.target === badgeModalOverlay) badgeModalOverlay.classList.add("hidden");
    });
  }
  document.querySelectorAll(".badge-modal-option").forEach(function(btn) {
    btn.addEventListener("click", function() {
      badgeContentType = this.dataset.value;
      chrome.storage.local.set({ badgeContentType: badgeContentType }, function() {
        updateBadgeContentLabel();
        badgeModalOverlay.classList.add("hidden");
        updateBadge();
      });
    });
  });
});

// ==================== 自定义提醒 ====================
// 防御：保存 t 引用，防止运行时回调参数覆盖全局 t
const _t = (typeof t === 'function') ? t : (key) => key;
const REMINDER_ICONS = ["⏰","💊","💧","🏃","🍽️","🏋️","📿","🧘","🚶","📋","🔔","🎒","🧪","✏️","🏥"];

let customReminders = [];
let editingReminderId = null;
let reminderSelectedIcon = "⏰";

function loadReminders(cb) {
  chrome.storage.local.get(["customReminders"], (data) => {
    customReminders = data.customReminders || [];
    if (cb) cb();
  });
}

function saveReminders() {
  setWithUndo("customReminders", customReminders, () => {
    chrome.runtime.sendMessage({ type: "REFRESH_REMINDERS" }).catch(() => {});
  });
}

function renderReminderList() {
  const list = document.getElementById("reminderList");
  if (!list) return;
  if (customReminders.length === 0) {
    list.innerHTML = `<div class="reminder-empty" data-i18n="noReminders">${_t("noReminders")}</div>`;
    applyI18n();
    return;
  }
  list.innerHTML = customReminders.map(r => `
    <div class="reminder-item" data-id="${r.id}">
      <div class="reminder-item-left">
        <span class="reminder-item-icon">${r.icon || "⏰"}</span>
        <div>
          <div class="reminder-item-label">${r.label}</div>
          <div class="reminder-item-times">${(r.times || []).map(time => _t("remindAt") + " " + time).join("，")}</div>
        </div>
      </div>
      <div class="reminder-item-actions">
        <button class="reminder-item-btn edit-reminder" data-id="${r.id}" data-tooltip="editReminder">✏️</button>
        <button class="reminder-item-btn delete-reminder" data-id="${r.id}" data-tooltip="delete">🗑️</button>
      </div>
    </div>
  `).join("");
  applyI18n();
}

function openReminderModal(reminder) {
  editingReminderId = reminder ? reminder.id : null;
  const modal = document.getElementById("reminderModal");
  const title = document.getElementById("reminderModalTitle");
  title.textContent = reminder ? t("editReminder") : t("addReminder");
  document.getElementById("reminderLabelInput").value = reminder ? reminder.label : "";
  reminderSelectedIcon = reminder ? (reminder.icon || "⏰") : "⏰";
  document.getElementById("reminderEnabledInput").checked = reminder ? (!!reminder.enabled) : true;

  const iconGrid = document.getElementById("reminderIconGrid");
  iconGrid.innerHTML = REMINDER_ICONS.map(ic =>
    `<button class="reminder-icon-btn ${ic === reminderSelectedIcon ? 'active' : ''}" data-icon="${ic}">${ic}</button>`
  ).join('');
  iconGrid.querySelectorAll(".reminder-icon-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      reminderSelectedIcon = btn.dataset.icon;
      iconGrid.querySelectorAll(".reminder-icon-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
    });
  });

  renderReminderTimes(reminder ? (reminder.times || []) : ["08:00"]);
  modal.classList.add("show");
  requestAnimationFrame(() => { if (window.updateCustomScrollbar) window.updateCustomScrollbar(); });
}

function renderReminderTimes(times) {
  const list = document.getElementById("reminderTimesList");
  list.innerHTML = times.map((t, i) => `
    <div class="reminder-time-row">
      <input type="time" class="reminder-time-input" value="${t}" data-idx="${i}" />
      <button class="reminder-time-remove" data-idx="${i}">×</button>
    </div>
  `).join('');
  list.querySelectorAll(".reminder-time-remove").forEach(btn => {
    btn.addEventListener("click", () => {
      times.splice(parseInt(btn.dataset.idx), 1);
      renderReminderTimes(times);
    });
  });
}

function closeReminderModal() {
  document.getElementById("reminderModal").classList.remove("show");
  editingReminderId = null;
  if (window.updateCustomScrollbar) window.updateCustomScrollbar();
}

function saveReminder() {
  const label = document.getElementById("reminderLabelInput").value.trim();
  if (!label) { showToast(t("reminderLabelRequired") || "请输入提醒名称"); return; }
  const enabled = document.getElementById("reminderEnabledInput").checked;
  const times = [];
  document.querySelectorAll(".reminder-time-input").forEach(inp => {
    if (inp.value) times.push(inp.value);
  });
  if (times.length === 0) { showToast(t("reminderTimeRequired") || "请至少添加一个时间"); return; }

  if (editingReminderId) {
    const idx = customReminders.findIndex(r => r.id === editingReminderId);
    if (idx >= 0) {
      customReminders[idx].label = label;
      customReminders[idx].icon = reminderSelectedIcon;
      customReminders[idx].times = times;
      customReminders[idx].enabled = enabled;
    }
    showToast(t("reminderUpdated"), undoToastOpts());
  } else {
    customReminders.push({
      id: "rem_" + Date.now(),
      label,
      icon: reminderSelectedIcon,
      times,
      enabled,
      lastTriggered: {}
    });
    showToast(t("reminderAdded"), undoToastOpts());
  }

  saveReminders();
  renderReminderList();
  closeReminderModal();
}

document.getElementById("addReminderBtn")?.addEventListener("click", () => openReminderModal(null));
document.getElementById("reminderModalClose")?.addEventListener("click", closeReminderModal);
document.getElementById("reminderModalCancel")?.addEventListener("click", closeReminderModal);
document.getElementById("reminderModalConfirm")?.addEventListener("click", saveReminder);
document.getElementById("reminderAddTimeBtn")?.addEventListener("click", () => {
  const list = document.getElementById("reminderTimesList");
  const currentTimes = [];
  list.querySelectorAll(".reminder-time-input").forEach(inp => currentTimes.push(inp.value || "08:00"));
  currentTimes.push("08:00");
  renderReminderTimes(currentTimes);
});

document.getElementById("reminderList")?.addEventListener("click", (e) => {
  const editBtn = e.target.closest(".edit-reminder");
  if (editBtn) {
    const r = customReminders.find(r => r.id === editBtn.dataset.id);
    if (r) openReminderModal(r);
    return;
  }
  const delBtn = e.target.closest(".delete-reminder");
  if (delBtn) {
    showConfirm(t("confirmDeleteReminder"), () => {
      customReminders = customReminders.filter(r => r.id !== delBtn.dataset.id);
      saveReminders();
      renderReminderList();
      showToast(t("reminderDeleted"), undoToastOpts());
    });
  }
});

loadReminders(() => renderReminderList());

// ==================== 捐赠支持 ====================
const donateBtn = document.getElementById("donateBtn");
const donateQrOverlay = document.getElementById("donateQrOverlay");
const donateQrClose = document.getElementById("donateQrClose");

if (donateBtn) {
  donateBtn.addEventListener("click", () => {
    if (donateQrOverlay) {
      donateQrOverlay.classList.add("show");
    }
  });
}

if (donateQrClose) {
  donateQrClose.addEventListener("click", () => {
    if (donateQrOverlay) {
      donateQrOverlay.classList.remove("show");
    }
  });
}

if (donateQrOverlay) {
  donateQrOverlay.addEventListener("click", (e) => {
    if (e.target === donateQrOverlay) {
      donateQrOverlay.classList.remove("show");
    }
  });
}

// 捐赠弹窗 tab 切换
document.querySelectorAll(".donate-qr-tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".donate-qr-tab").forEach(t => t.classList.remove("active"));
    document.querySelectorAll(".donate-qr-panel").forEach(p => p.classList.remove("active"));
    tab.classList.add("active");
    const panel = document.getElementById("donatePanel" + tab.dataset.tab.charAt(0).toUpperCase() + tab.dataset.tab.slice(1));
    if (panel) panel.classList.add("active");
  });
});

// ==================== 经期记录功能（开关式） ====================
let periodCalendarYear = new Date().getFullYear();
let periodCalendarMonth = new Date().getMonth();
let periodCycles = []; // { startDate, endDate, days }
// 预测设置：用户在预测横幅的齿轮里手动指定；null = 自动按历史平均
let periodCycleLength = null;
let periodDuration = null;
// 没有任何已结束周期时的默认经期天数
const PERIOD_PREDICT_DEFAULT_DURATION = 6;
let selectedMood = 0;
let selectedPain = 0;
let selectedSymptoms = [];
let selectedFlow = 0;

// 迁移旧数据（periodRecords → periodCycles）
function migratePeriodData(records, callback) {
  const dates = Object.keys(records)
    .filter(d => records[d] && records[d].flow > 0)
    .sort();
  if (dates.length === 0) return callback([]);
  const cycles = [];
  let curStart = dates[0], curEnd = dates[0];
  for (let i = 1; i < dates.length; i++) {
    const prev = new Date(curEnd + "T00:00:00");
    const curr = new Date(dates[i] + "T00:00:00");
    const gap = Math.round((curr - prev) / 86400000);
    if (gap <= 2) {
      curEnd = dates[i];
    } else {
      cycles.push({ startDate: curStart, endDate: curEnd });
      curStart = dates[i];
      curEnd = dates[i];
    }
  }
  cycles.push({ startDate: curStart, endDate: curEnd });
  callback(cycles);
}

// 加载经期周期数据
function loadPeriodCycles(callback) {
  chrome.storage.local.get(
    ["periodCycles", "periodRecords", "periodCycleLength", "periodDuration"],
    (data) => {
    // 预测设置：只接受正整数，其余（含空/0/旧数据）当作"自动"
    const toPositiveInt = (v) => {
      const n = typeof v === "string" ? parseInt(v, 10) : v;
      return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
    };
    periodCycleLength = toPositiveInt(data.periodCycleLength);
    periodDuration = toPositiveInt(data.periodDuration);
    if (data.periodCycles) {
      periodCycles = data.periodCycles;
      // 兼容旧数据：将 mood/symptoms/remark 迁移到 days 中
      periodCycles.forEach(c => {
        if (c.mood !== undefined || c.symptoms !== undefined || c.remark !== undefined) {
          if (!c.days) c.days = {};
          if (c.startDate && !c.days[c.startDate]) {
            c.days[c.startDate] = {
              mood: c.mood !== undefined ? c.mood : undefined,
              symptoms: c.symptoms || [],
              remark: c.remark || ""
            };
          }
          // 清除旧字段
          delete c.mood;
          delete c.symptoms;
          delete c.remark;
        }
        if (!c.days) c.days = {};
      });
      // 保存迁移后的数据（迁移不进撤销栈）
      persistRecords('periodCycles', periodCycles, null, { skipUndo: true });
      if (callback) callback();
    } else if (data.periodRecords) {
      migratePeriodData(data.periodRecords, (cycles) => {
        periodCycles = cycles;
        // 同样做旧数据迁移
        periodCycles.forEach(c => {
          if (!c.days) c.days = {};
        });
        persistRecords('periodCycles', periodCycles, () => {
          chrome.storage.local.remove(["periodRecords"]);
          if (callback) callback();
        }, { skipUndo: true });
      });
    } else {
      periodCycles = [];
      if (callback) callback();
    }
  });
}

// 保存经期周期数据
// 数据清洗：自动修复结束日期早于开始日期的错乱周期
function sanitizePeriodCycles() {
  periodCycles.forEach(c => {
    if (c.endDate && c.startDate && c.endDate < c.startDate) {
      const tmp = c.startDate;
      c.startDate = c.endDate;
      c.endDate = tmp;
    }
  });
}

function savePeriodCycles() {
  sanitizePeriodCycles();
  persistRecords('periodCycles', periodCycles, () => {
    renderPeriodCalendar();
    updatePeriodStats();
    renderPeriodBarChart();
    renderPeriodCycleTable();
  });
}

// 获取进行中的经期
function getActivePeriod() {
  return periodCycles.find(c => c.endDate === null);
}

// 按开始日期升序排列周期（不改变原数组）
function sortPeriodCyclesByStart(cycles = periodCycles) {
  return [...cycles].sort((a, b) => a.startDate.localeCompare(b.startDate));
}

// 计算标准月经周期长度：相邻两次月经第一天的间隔天数
// 医学常见范围 21-35 天，可接受统计范围 10-90 天（过滤明显异常或漏记数据）
function computePeriodCycleLengths(cycles = periodCycles, minDays = 10, maxDays = 90) {
  const sorted = sortPeriodCyclesByStart(cycles);
  const lens = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const start = new Date(sorted[i].startDate + "T00:00:00");
    const nextStart = new Date(sorted[i + 1].startDate + "T00:00:00");
    const len = Math.round((nextStart - start) / 86400000);
    if (len >= minDays && len <= maxDays) lens.push(len);
  }
  return lens;
}

// 为每个周期附加持续天数和到下一个周期的长度
function getPeriodCyclesWithStats(cycles = periodCycles) {
  const sorted = sortPeriodCyclesByStart(cycles);
  return sorted.map((cycle, i) => {
    const start = new Date(cycle.startDate + "T00:00:00");
    const duration = cycle.endDate
      ? Math.max(1, Math.round((new Date(cycle.endDate + "T00:00:00") - start) / 86400000) + 1)
      : null;
    let cycleLen = null;
    if (i < sorted.length - 1) {
      const nextStart = new Date(sorted[i + 1].startDate + "T00:00:00");
      const len = Math.round((nextStart - start) / 86400000);
      if (len >= 10 && len <= 90) cycleLen = len;
    }
    return { cycle, start, duration, cycleLen };
  });
}

// 医学标准阈值：周期长度 21-35 天，经期天数 2-8 天
const PERIOD_CYCLE_MIN_DAYS = 21;
const PERIOD_CYCLE_MAX_DAYS = 35;
const PERIOD_DURATION_MIN_DAYS = 2;
const PERIOD_DURATION_MAX_DAYS = 8;

// 周期长度是否异常（<21 天频发 / >35 天稀发）
function isCycleLenAbnormal(len) {
  return len < PERIOD_CYCLE_MIN_DAYS || len > PERIOD_CYCLE_MAX_DAYS;
}

// 经期天数是否异常（<2 天或 >8 天）
function isDurationAbnormal(dur) {
  return dur < PERIOD_DURATION_MIN_DAYS || dur > PERIOD_DURATION_MAX_DAYS;
}

// 格式化日期为 YYYY-MM-DD
function formatDateStr(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// 预测下次经期
// 规则：① 周期长度优先用手动设置，未设置则用「相邻两次经期开始日的平均间隔」（只取 10~90 天，过滤漏记）；
// ② 经期天数优先用手动设置，未设置则用已结束周期的平均天数，一个都没有时默认 6 天；
// ③ 正在经期中不预测（和旧行为一致）；手动设了周期长度时，有一条记录就能预测（不再要求 ≥2 条）。
// overrides: { cycle, duration } 传 null 表示"该项按自动"，不传则用当前设置（供设置弹窗实时预览）
function computePeriodPrediction(overrides = {}) {
  const cycleSetting = "cycle" in overrides ? overrides.cycle : periodCycleLength;
  const durationSetting = "duration" in overrides ? overrides.duration : periodDuration;

  const sorted = sortPeriodCyclesByStart(periodCycles);
  if (!sorted.length) return null;

  const gaps = computePeriodCycleLengths(periodCycles, 10, 90);
  const autoCycle = gaps.length ? Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length) : null;

  const completed = periodCycles.filter(c => c.endDate);
  let autoDuration = PERIOD_PREDICT_DEFAULT_DURATION;
  if (completed.length) {
    const durs = completed.map(c =>
      Math.max(1, Math.round((new Date(c.endDate + "T00:00:00") - new Date(c.startDate + "T00:00:00")) / 86400000) + 1)
    );
    autoDuration = Math.round(durs.reduce((a, b) => a + b, 0) / durs.length);
  }

  const cycleLength = cycleSetting || autoCycle;
  const duration = durationSetting || autoDuration;
  const inProgress = !!getActivePeriod();

  // 周期长度算不出来（记录不足且没手动设置）或正在经期中 → 不预测
  if (!cycleLength || inProgress) {
    return { start: null, end: null, cycleLength, duration, autoCycle, autoDuration, cycleManual: !!cycleSetting, durationManual: !!durationSetting, inProgress };
  }

  const ps = new Date(sorted[sorted.length - 1].startDate + "T00:00:00");
  ps.setDate(ps.getDate() + cycleLength);
  const pe = new Date(ps);
  pe.setDate(pe.getDate() + duration - 1);

  return {
    start: formatDateStr(ps),
    end: formatDateStr(pe),
    cycleLength,
    duration,
    autoCycle,
    autoDuration,
    cycleManual: !!cycleSetting,
    durationManual: !!durationSetting,
    inProgress
  };
}

// 获取日期范围内的所有日期字符串
function getDatesInRange(startDate, endDate) {
  const dates = [];
  let start = new Date(startDate);
  let end = endDate ? new Date(endDate) : new Date(getToday());
  // 防御：结束日期早于开始日期时自动交换，避免错乱数据导致空范围
  if (end < start) {
    const tmp = start; start = end; end = tmp;
  }
  const cur = new Date(start);
  while (cur <= end) {
    dates.push(formatDateStr(cur));
    cur.setDate(cur.getDate() + 1);
  }
  return dates;
}

// 当前选中的经期日期（用于按天记录心情/症状）
let selectedPeriodDate = null;

// 未保存标记
let periodUnsaved = false;
function markPeriodUnsaved() {
  periodUnsaved = true;
  const btn = document.getElementById("periodSaveMoodBtn");
  if (btn) btn.classList.add("unsaved");
}
function clearPeriodUnsaved() {
  periodUnsaved = false;
  const btn = document.getElementById("periodSaveMoodBtn");
  if (btn) btn.classList.remove("unsaved");
}

// 返回某日期的经期强度等级 1~4（不在经期返回 0）
function getPeriodIntensity(dateStr) {
  for (let i = 0; i < periodCycles.length; i++) {
    const cycle = periodCycles[i];
    const range = getDatesInRange(cycle.startDate, cycle.endDate);
    if (range.includes(dateStr)) {
      const idx = range.indexOf(dateStr);
      return Math.min(4, Math.ceil((idx + 1) / 2));
    }
  }
  return 0;
}

// 渲染经期日历
function renderPeriodCalendar() {
  const calendarDays = document.getElementById("periodCalendarDays");
  if (!calendarDays) return;
  calendarDays.innerHTML = "";

  const firstDay = new Date(periodCalendarYear, periodCalendarMonth, 1);
  const lastDay = new Date(periodCalendarYear, periodCalendarMonth + 1, 0);
  const startDay = safeGetDay(periodCalendarYear, periodCalendarMonth, 1);
  const daysInMonth = lastDay.getDate();
  const today = getToday();

  // 预测下次经期（手动设置优先，否则按历史均值推算）
  const prediction = computePeriodPrediction();
  const predictedStart = prediction ? prediction.start : null;
  const predictedEnd = prediction ? prediction.end : null;

  // 前置空白填充
  for (let i = 0; i < startDay; i++) {
    const emptyCell = document.createElement("div");
    emptyCell.className = "day-cell empty";
    calendarDays.appendChild(emptyCell);
  }

  // 添加本月日期
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${periodCalendarYear}-${String(periodCalendarMonth + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const day = document.createElement("div");
    day.className = "day-cell";
    day.textContent = d;
    day.dataset.date = dateStr;

    if (dateStr === today) {
      day.classList.add("today");
    }

    // 检查是否属于某个经期周期并着色
    let inCycle = false;
    for (let i = 0; i < periodCycles.length; i++) {
      const cycle = periodCycles[i];
      const range = getDatesInRange(cycle.startDate, cycle.endDate);
      if (range.includes(dateStr)) {
        const idx = range.indexOf(dateStr);
        const intensity = Math.min(4, Math.ceil((idx + 1) / 2));
        day.classList.add(`period-day-${intensity}`);
        inCycle = true;

        // 显示该天的心情 emoji
        const dayData = (cycle.days || {})[dateStr];
        if (dayData && dayData.mood !== undefined && dayData.mood >= 0) {
          const moodEmojis = t("periodMoodEmojis") || [];
          const moodEmoji = moodEmojis[dayData.mood] || "";
          if (moodEmoji) {
            const moodEl = document.createElement("span");
            moodEl.className = "day-mood";
            moodEl.textContent = moodEmoji;
            day.appendChild(moodEl);
          }
        }
        break;
      }
    }

    // 预测经期高亮（非实际经期、且在预测区间内）
    if (!inCycle && predictedStart && predictedEnd && dateStr >= predictedStart && dateStr <= predictedEnd) {
      day.classList.add("period-predicted");
    }

    // 经期日期：悬浮显示 tooltip，点击进入编辑
    if (inCycle) {
      day.classList.add("period-date");
      day.classList.add("has-delete-btn"); // 用于CSS定位

      // 添加删除周期的X按钮（右上角，悬停显示）
      const deleteBtn = document.createElement("button");
      deleteBtn.className = "period-cell-delete-btn";
      deleteBtn.innerHTML = "×";
      deleteBtn.setAttribute("data-tooltip", "periodClearCycle");
      deleteBtn.addEventListener("click", (ev) => {
        ev.stopPropagation(); // 阻止触发日期点击事件
        showConfirm(t("periodClearCycleConfirm") || "确定清除本次周期记录吗？", () => {
          // 找到该日期所属的cycle，删除整个cycle
          const targetCycle = getCycleByDate(dateStr);
          if (targetCycle) {
            const idx = periodCycles.indexOf(targetCycle);
            if (idx !== -1) {
              periodCycles.splice(idx, 1);
              savePeriodCycles();
              showToast(t("periodCycleCleared") || "该周期记录已清除", undoToastOpts());
              // 如果当前选中的日期在被删除的cycle中，清空选中状态
              if (selectedPeriodDate) {
                const range = getDatesInRange(targetCycle.startDate, targetCycle.endDate);
                if (range.includes(selectedPeriodDate)) {
                  selectedPeriodDate = null;
                  selectMood(-1);
                  selectSymptoms([]);
                  selectBloodColor(-1);
                  const remarkInput = document.getElementById("periodRemarkInput");
                  if (remarkInput) remarkInput.value = "";
                  clearPeriodUnsaved();
                  updatePeriodToggleBtn();
                }
              }
            }
          }
        });
      });
      day.appendChild(deleteBtn);

      // 悬浮显示 tooltip
      day.addEventListener("mouseenter", (e) => {
        const targetCycle = getCycleByDate(dateStr);
        const dayData = targetCycle ? ((targetCycle.days || {})[dateStr] || {}) : {};
        const range = targetCycle ? getDatesInRange(targetCycle.startDate, targetCycle.endDate) : [];
        const dayIdx = range.indexOf(dateStr) + 1;
        showPeriodTooltip(e, dateStr, targetCycle, dayData, day, dayIdx);
      });
      day.addEventListener("mouseleave", () => {
        hidePeriodTooltip();
      });
      // 点击选中日期，进入编辑模式（先检查未保存）
      day.addEventListener("click", () => {
        if (periodUnsaved) {
          showConfirm(t("periodUnsavedConfirm"), () => {
            clearPeriodUnsaved();
            selectPeriodDate(dateStr);
          });
          return;
        }
        selectPeriodDate(dateStr);
      });
      if (selectedPeriodDate === dateStr) {
        day.classList.add("selected-period-day");
      }
    } else {
      // 非经期日期：点击仅选中该日期（不直接创建周期，由 Toggle 控制开始/结束）
      day.style.cursor = "pointer";
      day.addEventListener("click", () => {
        if (periodUnsaved) {
          showConfirm(t("periodUnsavedConfirm"), () => {
            clearPeriodUnsaved();
            selectPeriodDate(dateStr);
          });
          return;
        }
        selectPeriodDate(dateStr);
      });
    }

    calendarDays.appendChild(day);
  }

  // 更新日历标题
  const titleEl = document.getElementById("periodCalendarTitle");
  if (titleEl) {
    titleEl.textContent = t("yearMonth", {
      y: periodCalendarYear,
      m: periodCalendarMonth + 1
    });
  }

  // 预测经期横幅（有记录就显示，右侧齿轮始终可进入预测设置）
  const banner = document.getElementById("periodPredictBanner");
  if (banner) {
    const textEl = document.getElementById("periodPredictText");
    if (!periodCycles.length) {
      banner.style.display = "none";
    } else {
      banner.style.display = "flex";
      let msg;
      if (predictedStart && predictedEnd) {
        msg = t("periodPredicted") + "：" + t("periodPredictRange", {
          start: predictedStart.slice(5),
          end: predictedEnd.slice(5)
        });
      } else if (prediction && prediction.inProgress) {
        msg = t("periodPredictInProgress");
      } else {
        msg = t("periodPredictNeedData");
      }
      if (textEl) textEl.textContent = msg;
    }
  }

  // 默认聚焦今天；若用户已手动选中日期（仍有效）则保留
  if (!selectedPeriodDate) {
    selectedPeriodDate = getToday();
  }
  selectPeriodDate(selectedPeriodDate);
}

// 根据日期找到所属周期
function getCycleByDate(dateStr) {
  return periodCycles.find(c => {
    const range = getDatesInRange(c.startDate, c.endDate);
    return range.includes(dateStr);
  });
}

// 选中某个日期（经期日或非经期日均可），加载/清空该天的心情/症状/备注
function selectPeriodDate(dateStr) {
  selectedPeriodDate = dateStr;

  // 更新日历高亮
  document.querySelectorAll("#periodCalendarDays .day-cell").forEach(el => {
    el.classList.toggle("selected-period-day", el.dataset.date === dateStr);
  });

  const cycle = getCycleByDate(dateStr);

  if (cycle) {
    // 加载该天数据
    const dayData = (cycle.days || {})[dateStr] || {};
    selectMood(dayData.mood !== undefined ? dayData.mood : -1);
    setPainSlider(dayData.pain !== undefined && dayData.pain >= 0 ? dayData.pain : 0);
    selectSymptoms(dayData.symptoms || []);
    setFlowSlider(dayData.flow !== undefined && dayData.flow >= 0 ? dayData.flow : 0);
    selectBloodColor(dayData.bloodColor !== undefined ? dayData.bloodColor : -1);

    const remarkInput = document.getElementById("periodRemarkInput");
    if (remarkInput) remarkInput.value = dayData.remark || "";

    // 展开详情内容区域（选中日期时展开，方便编辑）
    const detailContent = document.getElementById("periodDetailContent");
    if (detailContent) detailContent.classList.add("show");
    const divider = document.getElementById("periodStatusDivider");
    if (divider && !divider.classList.contains("show")) divider.classList.add("show");
  } else {
    // 非经期日：清空并折叠详情
    selectMood(-1);
    setPainSlider(0);
    selectSymptoms([]);
    setFlowSlider(0);
    selectBloodColor(-1);
    const remarkInput = document.getElementById("periodRemarkInput");
    if (remarkInput) remarkInput.value = "";
    const detailContent = document.getElementById("periodDetailContent");
    if (detailContent) detailContent.classList.remove("show");
    const divider = document.getElementById("periodStatusDivider");
    if (divider) divider.classList.remove("show");
  }

  clearPeriodUnsaved();
  // 更新状态文字（天数跟随选中日期）
  updatePeriodToggleBtn();
}

// ==================== 经期日历悬浮 tooltip ====================
let periodTooltipTimeout = null;

function showPeriodTooltip(e, dateStr, cycle, dayData, targetElement, dayIndex) {
  clearTimeout(periodTooltipTimeout);
  const tooltip = document.getElementById("periodTooltip");
  if (!tooltip) return;

  try {
    // 日期 + 第几天
    const dateEl = tooltip.querySelector(".pt-date");
    if (dateEl) {
      let dateText = formatDateDisplay(dateStr);
      if (dayIndex !== undefined && dayIndex >= 1) {
        dateText += ` · ${t("periodDay", { n: dayIndex })}`;
      }
      dateEl.textContent = dateText;
    }

    // 心情
    const moodEl = document.getElementById("ptMood");
    if (moodEl) {
      if (dayData && dayData.mood !== undefined && dayData.mood >= 0) {
        const moodTexts = t("periodMoods") || [];
        const moodEmojis = t("periodMoodEmojis") || [];
        moodEl.innerHTML = `<span class="pt-label">${t("periodMoodLabel")}</span><span>${moodEmojis[dayData.mood] || ""} ${moodTexts[dayData.mood] || ""}</span>`;
        moodEl.style.display = "flex";
      } else {
        moodEl.style.display = "none";
      }
    }

    // 痛感
    const painEl = document.getElementById("ptPain");
    if (painEl) {
      if (dayData && dayData.pain !== undefined && dayData.pain >= 0) {
        const painTexts = t("periodPainLevels") || [];
        const painEmojis = t("periodPainEmojis") || [];
        painEl.innerHTML = `<span class="pt-label">${t("periodPainLabel")}</span><span>${painEmojis[dayData.pain] || ""} ${painTexts[dayData.pain] || ""}</span>`;
        painEl.style.display = "flex";
      } else {
        painEl.style.display = "none";
      }
    }

    // 症状
    const symptomsEl = document.getElementById("ptSymptoms");
    if (symptomsEl) {
      if (dayData && dayData.symptoms && dayData.symptoms.length > 0) {
        const symptomTexts = t("periodSymptoms") || [];
        const symptomEmojis = t("periodSymptomEmojis") || [];
        const symptomsHtml = dayData.symptoms.map(s => {
          return `${symptomEmojis[s] || ""} ${symptomTexts[s] || ""}`;
        }).join(" ");
        symptomsEl.innerHTML = `<span class="pt-label">${t("periodSymptomsLabel")}</span><span>${symptomsHtml}</span>`;
        symptomsEl.style.display = "flex";
      } else {
        symptomsEl.style.display = "none";
      }
    }

    // 流量
    const flowEl = document.getElementById("ptFlow");
    if (flowEl) {
      if (dayData && dayData.flow !== undefined && dayData.flow >= 0) {
        const flowTexts = t("periodFlowLevels") || [];
        const flowEmojis = t("periodFlowEmojis") || [];
        flowEl.innerHTML = `<span class="pt-label">${t("periodFlowLabel")}</span><span>${flowEmojis[dayData.flow] || ""} ${flowTexts[dayData.flow] || ""}</span>`;
        flowEl.style.display = "flex";
      } else {
        flowEl.style.display = "none";
      }
    }

    // 血的颜色
    const bloodEl = document.getElementById("ptBlood");
    if (bloodEl) {
      if (dayData && dayData.bloodColor !== undefined && dayData.bloodColor >= 0) {
        const colorNames = t("periodBloodColors") || [];
        const colorValues = BLOOD_COLOR_VALUES;
        const idx = dayData.bloodColor;
        bloodEl.innerHTML = `<span class="pt-label">${t("periodBloodColorLabel")}</span><span style="display:inline-flex;align-items:center;gap:4px;"><span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${colorValues[idx]};border:1px solid rgba(0,0,0,0.12);"></span>${colorNames[idx] || ""}</span>`;
        bloodEl.style.display = "flex";
      } else {
        bloodEl.style.display = "none";
      }
    }

    // 备注
    const remarkEl = document.getElementById("ptRemark");
    if (remarkEl) {
      if (dayData && dayData.remark) {
        remarkEl.textContent = dayData.remark;
        remarkEl.style.display = "block";
      } else {
        remarkEl.style.display = "none";
      }
    }

    // 定位 tooltip（显示在日期单元格下方）
    positionPeriodTooltip(e, targetElement);
    tooltip.classList.add("show");
  } catch (err) {
    console.error("showPeriodTooltip error:", err);
  }
}

function hidePeriodTooltip() {
  clearTimeout(periodTooltipTimeout);
  periodTooltipTimeout = setTimeout(() => {
    const tooltip = document.getElementById("periodTooltip");
    if (tooltip) tooltip.classList.remove("show");
  }, 150);
}

function positionPeriodTooltip(e, targetElement) {
  const tooltip = document.getElementById("periodTooltip");
  if (!tooltip) return;

  // 临时显示以获取尺寸
  tooltip.style.visibility = "hidden";
  tooltip.style.display = "block";
  const tooltipRect = tooltip.getBoundingClientRect();
  tooltip.style.display = "";
  tooltip.style.visibility = "";

  let left, top;
  if (targetElement) {
    // 基于目标元素定位：在元素下方居中
    const rect = targetElement.getBoundingClientRect();
    left = rect.left + rect.width / 2 - tooltipRect.width / 2;
    if (left < 8) left = 8;
    top = rect.bottom + 8;
    // 如果超出视口下方，则显示在元素上方
    if (top + tooltipRect.height > window.innerHeight - 8) {
      top = rect.top - tooltipRect.height - 8;
    }
  } else {
    // 回退到鼠标位置定位
    const x = e.clientX;
    const y = e.clientY;
    const offsetX = 12;
    const offsetY = 12;
    left = x + offsetX;
    top = y + offsetY;
    if (left + tooltipRect.width > window.innerWidth) {
      left = x - tooltipRect.width - offsetX;
    }
    if (top + tooltipRect.height > window.innerHeight) {
      top = y - tooltipRect.height - offsetY;
    }
  }

  if (left + tooltipRect.width > window.innerWidth - 8) {
    left = window.innerWidth - tooltipRect.width - 8;
  }
  if (top < 8) top = 8;

  tooltip.style.left = left + "px";
  tooltip.style.top = top + "px";
}

// 更新经期状态卡片（Toggle + 状态文字 + 详情区域）
function updatePeriodToggleBtn() {
  const input = document.getElementById("periodToggleInput");
  const statusText = document.getElementById("periodStatusText");
  const divider = document.getElementById("periodStatusDivider");
  const detailContent = document.getElementById("periodDetailContent");
  if (!input || !statusText) return;

  // 优先使用选中的日期，没有选中则用今天
  const targetDate = selectedPeriodDate || getToday();

  // 使用 getCycleByDate 一致地查找周期（与 selectPeriodDate 相同逻辑）
  const cycle = getCycleByDate(targetDate);
  const isPeriod = !!cycle;

  input.checked = isPeriod;

  if (isPeriod && cycle) {
    const range = getDatesInRange(cycle.startDate, cycle.endDate);
    const dayIndex = range.indexOf(targetDate) + 1;
    statusText.textContent = t("periodStatusOn") + (dayIndex > 0 ? " · " + t("periodDay", { n: dayIndex }) : "");
    statusText.classList.add("active");
    if (divider) divider.classList.add("show");
    if (detailContent) detailContent.classList.add("show");
  } else {
    statusText.textContent = t("periodStatusOff");
    statusText.classList.remove("active");
    if (divider) divider.classList.remove("show");
    if (detailContent) detailContent.classList.remove("show");
  }
}

// 选择心情
function selectMood(mood) {
  selectedMood = mood;
  const btns = document.querySelectorAll("#periodMoodBtns .period-mood-btn");
  btns.forEach((btn, idx) => {
    btn.classList.toggle("active", idx === mood && mood >= 0);
  });
}

// 选择症状
function selectSymptoms(symptoms) {
  selectedSymptoms = symptoms || [];
  const btns = document.querySelectorAll("#periodSymptomBtns .period-symptom-btn");
  btns.forEach((btn, idx) => {
    btn.classList.toggle("active", selectedSymptoms.includes(idx));
  });
}

// 初始化心情按钮
function initPeriodMoodBtns() {
  const container = document.getElementById("periodMoodBtns");
  if (!container) return;
  const moodEmojis = t("periodMoodEmojis");
  container.innerHTML = "";
  moodEmojis.forEach((emoji, idx) => {
    const btn = document.createElement("button");
    btn.className = "period-mood-btn";
    btn.textContent = emoji;
    btn.dataset.mood = idx;
    const moodTexts = t("periodMoods");
    btn.dataset.tooltip = moodTexts[idx] || "";
    btn.addEventListener("click", () => {
      selectMood(idx);
      markPeriodUnsaved();
    });
    container.appendChild(btn);
  });
}

// 初始化症状按钮
function initPeriodSymptomBtns() {
  const container = document.getElementById("periodSymptomBtns");
  if (!container) return;
  const symptoms = t("periodSymptoms");
  const symptomEmojis = t("periodSymptomEmojis");
  container.innerHTML = "";
  symptoms.forEach((symptom, idx) => {
    const btn = document.createElement("button");
    btn.className = "period-symptom-btn";
    btn.innerHTML = `${symptomEmojis[idx]} ${symptom}`;
    btn.dataset.symptom = idx;
    btn.addEventListener("click", () => {
      const symptomIdx = parseInt(btn.dataset.symptom);
      if (selectedSymptoms.includes(symptomIdx)) {
        selectedSymptoms = selectedSymptoms.filter(s => s !== symptomIdx);
      } else {
        selectedSymptoms.push(symptomIdx);
      }
      selectSymptoms(selectedSymptoms);
      markPeriodUnsaved();
    });
    container.appendChild(btn);
  });
}

// 初始化血的颜色按钮
const BLOOD_COLOR_VALUES = ["#e53e3e", "#8b0000", "#8b4513", "#ffb6c1", "#ffa500"];
function initPeriodBloodColorBtns() {
  const container = document.getElementById("periodBloodColorBtns");
  if (!container) return;
  const colors = t("periodBloodColors");
  container.innerHTML = "";
  colors.forEach((name, idx) => {
    const btn = document.createElement("button");
    btn.className = "period-blood-btn";
    btn.dataset.colorIdx = idx;
    btn.innerHTML = `<span class="period-blood-swatch" style="background:${BLOOD_COLOR_VALUES[idx]}"></span>`;
    btn.dataset.tooltip = name;
    btn.addEventListener("click", () => { selectBloodColor(idx); markPeriodUnsaved(); });
    container.appendChild(btn);
  });
}

// 选择血的颜色
let selectedBloodColor = -1;
function selectBloodColor(idx) {
  if (selectedBloodColor === idx) {
    selectedBloodColor = -1;
  } else {
    selectedBloodColor = idx;
  }
  document.querySelectorAll("#periodBloodColorBtns .period-blood-btn").forEach(btn => {
    btn.classList.toggle("selected", parseInt(btn.dataset.colorIdx) === selectedBloodColor);
  });
}

// 痛感 Slider 逻辑 - 动态读取 i18n
function getPainEmojis() {
  const lang = currentLang || "zh";
  const raw = (I18N[lang] && I18N[lang]["periodPainEmojis"]) || I18N["zh"]["periodPainEmojis"];
  return raw || ["😊", "🙂", "😣", "😫", "😭"];
}
function getPainLevels() {
  const lang = currentLang || "zh";
  const raw = (I18N[lang] && I18N[lang]["periodPainLevels"]) || I18N["zh"]["periodPainLevels"];
  return raw || ["无明显痛感", "轻微疼痛", "中度疼痛", "重度疼痛", "剧烈疼痛"];
}

function initPeriodPainSlider() {
  const slider = document.getElementById("periodPainSlider");
  const emojiEl = document.getElementById("periodPainEmoji");
  const labelEl = document.getElementById("periodPainLabel");
  const ticksEl = document.getElementById("periodPainTicks");
  if (!slider || !emojiEl || !labelEl) return;

  // 动态生成 emoji ticks（6 档，按档位精确对齐 thumb 中心）
  if (ticksEl) {
    const emojis = getPainEmojis();
    const max = emojis.length - 1;
    ticksEl.innerHTML = emojis.map((e, i) =>
      `<span style="left:calc(8px + (100% - 16px) * ${i / max})" data-val="${i}">${e}</span>`
    ).join("");
    ticksEl.querySelectorAll("span").forEach(sp => {
      sp.addEventListener("click", () => {
        slider.value = sp.dataset.val;
        updatePainDisplay(slider.value);
        highlightPainTick(parseInt(sp.dataset.val));
        markPeriodUnsaved();
      });
    });
    highlightPainTick(parseInt(slider.value));
  }

  function updatePainDisplay(val) {
    const v = parseInt(val);
    const emojis = getPainEmojis();
    const levels = getPainLevels();
    emojiEl.textContent = emojis[v] || "";
    labelEl.textContent = levels[v] || "";
    labelEl.style.color = "var(--period)";
    selectedPain = v;
  }

  function highlightPainTick(val) {
    if (!ticksEl) return;
    ticksEl.querySelectorAll("span").forEach(s => s.classList.remove("active"));
    const sp = ticksEl.querySelector(`span[data-val="${val}"]`);
    if (sp) sp.classList.add("active");
  }

  slider.addEventListener("input", (e) => {
    updatePainDisplay(e.target.value);
    highlightPainTick(parseInt(e.target.value));
    markPeriodUnsaved();
  });

  // 初始化显示
  updatePainDisplay(slider.value);
}

function setPainSlider(val) {
  const slider = document.getElementById("periodPainSlider");
  if (!slider) return;
  const v = Math.max(0, parseInt(val));
  slider.value = v;
  const emojiEl = document.getElementById("periodPainEmoji");
  const labelEl = document.getElementById("periodPainLabel");
  const emojis = getPainEmojis();
  const levels = getPainLevels();
  if (emojiEl) emojiEl.textContent = emojis[v] || "";
  if (labelEl) {
    labelEl.textContent = levels[v] || "";
    labelEl.style.color = "var(--period)";
  }
  const ticksEl = document.getElementById("periodPainTicks");
  if (ticksEl) {
    ticksEl.querySelectorAll("span").forEach(s => s.classList.remove("active"));
    const sp = ticksEl.querySelector(`span[data-val="${v}"]`);
    if (sp) sp.classList.add("active");
  }
  selectedPain = v;
}

// 流量 Slider 逻辑 - 动态读取 i18n
function getFlowEmojis() {
  const lang = currentLang || "zh";
  const raw = (I18N[lang] && I18N[lang]["periodFlowEmojis"]) || I18N["zh"]["periodFlowEmojis"];
  return raw || ["🩲", "🩹", "💧", "💦", "🌊"];
}
function getFlowLevels() {
  const lang = currentLang || "zh";
  const raw = (I18N[lang] && I18N[lang]["periodFlowLevels"]) || I18N["zh"]["periodFlowLevels"];
  return raw || ["很少", "少", "中", "多", "很多"];
}

function initPeriodFlowSlider() {
  const slider = document.getElementById("periodFlowSlider");
  const emojiEl = document.getElementById("periodFlowEmoji");
  const labelEl = document.getElementById("periodFlowLabel");
  const ticksEl = document.getElementById("periodFlowTicks");
  if (!slider || !emojiEl || !labelEl) return;

  // 动态生成 emoji ticks（6 档，按档位精确对齐 thumb 中心）
  if (ticksEl) {
    const emojis = getFlowEmojis();
    const max = emojis.length - 1;
    ticksEl.innerHTML = emojis.map((e, i) =>
      `<span style="left:calc(8px + (100% - 16px) * ${i / max})" data-val="${i}">${e}</span>`
    ).join("");
    ticksEl.querySelectorAll("span").forEach(sp => {
      sp.addEventListener("click", () => {
        slider.value = sp.dataset.val;
        updateFlowDisplay(slider.value);
        highlightFlowTick(parseInt(sp.dataset.val));
        markPeriodUnsaved();
      });
    });
    highlightFlowTick(parseInt(slider.value));
  }

  function updateFlowDisplay(val) {
    const v = parseInt(val);
    const emojis = getFlowEmojis();
    const levels = getFlowLevels();
    emojiEl.textContent = emojis[v] || "";
    labelEl.textContent = levels[v] || "";
    labelEl.style.color = "var(--period)";
    selectedFlow = v;
  }

  function highlightFlowTick(val) {
    if (!ticksEl) return;
    ticksEl.querySelectorAll("span").forEach(s => s.classList.remove("active"));
    const sp = ticksEl.querySelector(`span[data-val="${val}"]`);
    if (sp) sp.classList.add("active");
  }

  slider.addEventListener("input", (e) => {
    updateFlowDisplay(e.target.value);
    highlightFlowTick(parseInt(e.target.value));
    markPeriodUnsaved();
  });

  // 初始化显示
  updateFlowDisplay(slider.value);
}

function setFlowSlider(val) {
  const slider = document.getElementById("periodFlowSlider");
  if (!slider) return;
  const v = Math.max(0, parseInt(val));
  slider.value = v;
  const emojiEl = document.getElementById("periodFlowEmoji");
  const labelEl = document.getElementById("periodFlowLabel");
  const emojis = getFlowEmojis();
  const levels = getFlowLevels();
  if (emojiEl) emojiEl.textContent = emojis[v] || "";
  if (labelEl) {
    labelEl.textContent = levels[v] || "";
    labelEl.style.color = "var(--period)";
  }
  const ticksEl = document.getElementById("periodFlowTicks");
  if (ticksEl) {
    ticksEl.querySelectorAll("span").forEach(s => s.classList.remove("active"));
    const sp = ticksEl.querySelector(`span[data-val="${v}"]`);
    if (sp) sp.classList.add("active");
  }
  selectedFlow = v;
}

// 监听语言切换，刷新 slider 显示
document.addEventListener("i18nApplied", () => {
  const painSlider = document.getElementById("periodPainSlider");
  const flowSlider = document.getElementById("periodFlowSlider");
  if (painSlider) {
    const v = parseInt(painSlider.value);
    const emojiEl = document.getElementById("periodPainEmoji");
    const labelEl = document.getElementById("periodPainLabel");
    const emojis = getPainEmojis();
    const levels = getPainLevels();
    if (emojiEl) emojiEl.textContent = emojis[v] || "";
    if (labelEl) {
      labelEl.textContent = levels[v] || "";
      labelEl.style.color = "var(--period)";
    }
    // 重新生成刻度（emoji 随语言变化）
    const ticksEl = document.getElementById("periodPainTicks");
    if (ticksEl) {
      const max = emojis.length - 1;
      ticksEl.innerHTML = emojis.map((e, i) =>
        `<span style="left:calc(8px + (100% - 16px) * ${i / max})" data-val="${i}">${e}</span>`
      ).join("");
      const sp = ticksEl.querySelector(`span[data-val="${v}"]`);
      if (sp) sp.classList.add("active");
    }
  }
  if (flowSlider) {
    const v = parseInt(flowSlider.value);
    const emojiEl = document.getElementById("periodFlowEmoji");
    const labelEl = document.getElementById("periodFlowLabel");
    const emojis = getFlowEmojis();
    const levels = getFlowLevels();
    if (emojiEl) emojiEl.textContent = emojis[v] || "";
    if (labelEl) {
      labelEl.textContent = levels[v] || "";
      labelEl.style.color = "var(--period)";
    }
    const ticksEl = document.getElementById("periodFlowTicks");
    if (ticksEl) {
      const max = emojis.length - 1;
      ticksEl.innerHTML = emojis.map((e, i) =>
        `<span style="left:calc(8px + (100% - 16px) * ${i / max})" data-val="${i}">${e}</span>`
      ).join("");
      const sp = ticksEl.querySelector(`span[data-val="${v}"]`);
      if (sp) sp.classList.add("active");
    }
  }
});

// 更新经期统计
function updatePeriodStats() {
  const completed = periodCycles.filter(c => c.endDate !== null);
  const total = completed.length;
  document.getElementById("periodTotalCycles").textContent = total || "--";

  if (total === 0) {
    document.getElementById("periodAvgCycle").textContent = "--";
    document.getElementById("periodAvgDuration").textContent = "--";
    document.getElementById("periodAbnormalCount").textContent = "--";
    const breakdownEl = document.getElementById("periodAbnormalBreakdown");
    if (breakdownEl) breakdownEl.textContent = "";
    return;
  }

  // 计算周期长度（按开始日升序后相邻周期起始日间隔）
  const cycleLengths = computePeriodCycleLengths(periodCycles, 10, 90);

  const avgCycle = cycleLengths.length > 0
    ? Math.round(cycleLengths.reduce((a, b) => a + b, 0) / cycleLengths.length)
    : 28;
  document.getElementById("periodAvgCycle").textContent = avgCycle + " " + t("periodBarChartDay");

  // 计算经期持续时间
  const durations = completed.map(c => {
    const s = new Date(c.startDate + "T00:00:00");
    const e = new Date(c.endDate + "T00:00:00");
    return Math.max(1, Math.round((e - s) / 86400000) + 1);
  });

  const avgDuration = durations.length > 0
    ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
    : 5;
  document.getElementById("periodAvgDuration").textContent = avgDuration + " " + t("periodBarChartDay");

  // 异常判定：按医学标准（周期 21-35 天，经期 2-8 天）
  const cycleAbnormal = cycleLengths.filter(isCycleLenAbnormal).length;
  const durationAbnormal = durations.filter(isDurationAbnormal).length;
  const totalAbnormal = cycleAbnormal + durationAbnormal;
  document.getElementById("periodAbnormalCount").textContent = totalAbnormal + " " + t("periodTimes");
  const breakdownEl = document.getElementById("periodAbnormalBreakdown");
  if (breakdownEl) {
    breakdownEl.textContent = `${t("periodCycleAbnormal")} ${cycleAbnormal} · ${t("periodDurationAbnormal")} ${durationAbnormal}`;
  }
}

// 渲染周期趋势条形图（圆角胶囊形，左右双条 + 均值参考线）
function renderPeriodBarChart() {
  const container = document.getElementById("periodBarChart");
  if (!container) return;

  // 获取最近6个已完成周期（按时间倒序）
  const stats = getPeriodCyclesWithStats(periodCycles);
  const completedStats = stats.filter(s => s.cycle.endDate !== null);
  if (completedStats.length === 0) {
    container.innerHTML = `<div style="color:var(--muted);text-align:center;padding:8px 0;font-size:11px;">${t("periodNoRecord")}</div>`;
    return;
  }

  const recent = completedStats.slice(-6); // 最近6个
  const sorted = [...recent].reverse(); // 倒序显示（最新的在上方）

  // 计算每条周期的周期长度和持续天数（统一用本地时间，避免UTC偏差）
  const chartData = sorted.map((s) => {
    return { cycle: s.cycle, duration: s.duration, cycleLen: s.cycleLen };
  });

  // 计算参考基准和异常阈值
  const allCycleLens = chartData.filter(d => d.cycleLen).map(d => d.cycleLen);
  const avgCycle = allCycleLens.length > 0
    ? Math.round(allCycleLens.reduce((a, b) => a + b, 0) / allCycleLens.length)
    : 28;
  const allDurations = chartData.map(d => d.duration);
  const avgDuration = allDurations.length > 0
    ? Math.round(allDurations.reduce((a, b) => a + b, 0) / allDurations.length)
    : 5;

  // 最大基准（含均值，确保均值线不溢出）
  const maxCycleLen = Math.max(...allCycleLens, 35, avgCycle);
  const maxDuration = Math.max(...allDurations, 8, avgDuration);
  const avgCyclePct = (avgCycle / maxCycleLen) * 100;
  const avgDurationPct = (avgDuration / maxDuration) * 100;

  let html = "";
  chartData.forEach((d, i) => {
    const seq = i + 1;

    // 周期长度：缺失时以 28 天估算（虚线占位），确保两条数据同时出现
    const cycleVal = d.cycleLen !== null ? d.cycleLen : 28;
    const cycleWidth = Math.max(6, (cycleVal / maxCycleLen) * 100);
    const durationWidth = (d.duration / maxDuration) * 100;

    const cycleAbnormal = d.cycleLen !== null && isCycleLenAbnormal(d.cycleLen);
    const durationAbnormal = isDurationAbnormal(d.duration);

    const cycleValueText = d.cycleLen !== null ? d.cycleLen : "≈" + 28;
    const cycleEstimateCls = d.cycleLen === null ? " bar-estimate" : "";
    const cycleAbnormalCls = cycleAbnormal ? " bar-abnormal" : "";
    const durAbnormalCls = durationAbnormal ? " bar-abnormal" : "";

    html += `<div class="bar-row">
      <div class="bar-label">#${seq}</div>
      <div class="bar-bars">
        <div class="bar-line">
          <div class="bar-track">
            <div class="bar-fill bar-fill-cycle${cycleEstimateCls}${cycleAbnormalCls}" style="width:${cycleWidth}%;"></div>
            <span class="bar-avg-line" style="left:${avgCyclePct}%;"></span>
          </div>
          <div class="bar-value${cycleEstimateCls}${cycleAbnormalCls}">${cycleValueText}</div>
        </div>
        <div class="bar-line">
          <div class="bar-track">
            <div class="bar-fill bar-fill-duration${durAbnormalCls}" style="width:${durationWidth}%;"></div>
            <span class="bar-avg-line" style="left:${avgDurationPct}%;"></span>
          </div>
          <div class="bar-value${durAbnormalCls}">${d.duration}</div>
        </div>
      </div>
    </div>`;
  });

  container.innerHTML = html;
}

// 渲染周期记录时间轴
function renderPeriodCycleTable() {
  const container = document.getElementById("periodCycleTable");
  if (!container) return;
  if (periodCycles.length === 0) {
    container.innerHTML = `<div class="tl-empty">
      <div class="tl-empty-icon">🩸</div>
      <div>${t("periodNoRecord")}</div>
    </div>`;
    return;
  }

  const active = getActivePeriod();
  const stats = getPeriodCyclesWithStats(periodCycles);
  const avgDuration = (() => {
    const completedStats = stats.filter(s => s.cycle.endDate !== null);
    if (completedStats.length === 0) return 5;
    const durs = completedStats.map(s => s.duration);
    return Math.round(durs.reduce((a, b) => a + b, 0) / durs.length);
  })();

  // 所有周期倒序显示（最新的在上方）
  const sorted = [...stats].reverse();

  let html = `<div class="tl-list"><div class="tl-line"></div>`;

  sorted.forEach((item) => {
    const cycle = item.cycle;
    const isActive = active && active.startDate === cycle.startDate;

    // 计算持续天数（统一归零时间，避免时分秒误差；防御负数）
    let duration = item.duration;
    let rangeStr = "";
    if (cycle.endDate) {
      const endFmt = cycle.endDate.slice(5); // MM-DD
      rangeStr = `${cycle.startDate.slice(5)} ~ ${endFmt}`;
    } else if (isActive) {
      const today = new Date(getToday() + "T00:00:00");
      duration = Math.max(1, Math.round((today - item.start) / 86400000) + 1);
      rangeStr = t("periodActiveShort");
    }

    // 计算周期长度（与下一个周期间隔；最新周期没有下一周期则显示 --）
    const cycleLenStr = item.cycleLen !== null
      ? item.cycleLen + " " + t("periodBarChartDay")
      : "--";

    // 进度百分比（仅进行中）
    let progressPct = 0;
    if (isActive) {
      progressPct = Math.min(100, Math.round((duration / avgDuration) * 100));
    }

    const cardClass = isActive ? "tl-card active" : "tl-card";
    const dotClass = isActive ? "tl-dot active" : "tl-dot";
    const titleText = isActive
      ? t("periodActive").replace("{n}", duration)
      : cycle.startDate;

    html += `<div class="tl-item">
      <div class="${dotClass}"></div>
      <div class="${cardClass}" data-start="${cycle.startDate}">
        <button class="tl-card-delete" data-start="${cycle.startDate}" title="${t("periodDelete") || "删除记录"}">×</button>
        <div class="tl-card-title">${titleText}</div>
        <div class="tl-card-range">${rangeStr ? rangeStr : cycle.startDate}</div>
        <div class="tl-card-meta">${t("periodCycleTableDuration")}: ${duration !== null ? duration + " " + t("periodBarChartDay") : '--'}  ·  ${t("periodCycleTableCycleLen")}: ${cycleLenStr}</div>
        ${isActive ? `<div class="tl-progress-bar"><div class="tl-progress-fill" data-pct="${progressPct}"></div></div>` : ""}
      </div>
    </div>`;
  });

  html += `</div>`;
  container.innerHTML = html;

  // 绑定历史记录卡片删除事件
  container.querySelectorAll(".tl-card-delete").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const start = btn.getAttribute("data-start");
      showConfirm(t("periodDeleteConfirm") || "确定删除这条经期记录吗？", () => {
        const idx = periodCycles.findIndex(c => c.startDate === start);
        if (idx >= 0) {
          periodCycles.splice(idx, 1);
          savePeriodCycles();
          updatePeriodToggleBtn();
          showToast(t("periodDeleted") || "记录已删除", undoToastOpts());
        }
      });
    });
  });

  // 进度条动画（延迟一帧让 DOM 先渲染）
  requestAnimationFrame(() => {
    container.querySelectorAll(".tl-progress-fill").forEach(el => {
      el.style.width = el.getAttribute("data-pct") + "%";
    });
  });
}

// ==================== 经期预测设置（周期长度 / 经期天数） ====================

// 弹窗里的"预测结果"预览文案（含无预测时的原因说明）
function periodPredictPreviewText(overrides) {
  const p = computePeriodPrediction(overrides);
  if (!p) return t("periodPredictNoRecord");
  if (p.start && p.end) {
    return t("periodPredicted") + "：" + t("periodPredictRange", {
      start: p.start.slice(5),
      end: p.end.slice(5)
    });
  }
  if (p.inProgress) return t("periodPredictInProgress");
  return t("periodPredictNeedData");
}

// 读取两个输入框：空 / 非法 → null（= 自动）
function readPredictInputs() {
  const parse = (id) => {
    const el = document.getElementById(id);
    const raw = el ? String(el.value).trim() : "";
    if (!raw) return null;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  return { cycle: parse("ppCycleInput"), duration: parse("ppDurationInput") };
}

function updatePeriodPredictPreview() {
  const el = document.getElementById("ppPreview");
  if (el) el.textContent = periodPredictPreviewText(readPredictInputs());
}

function openPeriodPredictModal() {
  const modal = document.getElementById("periodPredictModal");
  if (!modal) return;
  const cycleEl = document.getElementById("ppCycleInput");
  const durEl = document.getElementById("ppDurationInput");
  if (cycleEl) cycleEl.value = periodCycleLength || "";
  if (durEl) durEl.value = periodDuration || "";
  // placeholder 显示"自动"会算出的值，让人知道留空会用什么
  const auto = computePeriodPrediction({ cycle: null, duration: null });
  if (cycleEl) cycleEl.placeholder = auto && auto.autoCycle ? String(auto.autoCycle) : t("periodPredictAuto");
  if (durEl) durEl.placeholder = auto && auto.autoDuration ? String(auto.autoDuration) : String(PERIOD_PREDICT_DEFAULT_DURATION);
  updatePeriodPredictPreview();
  modal.classList.remove("hidden");
}

function closePeriodPredictModal() {
  const modal = document.getElementById("periodPredictModal");
  if (modal) modal.classList.add("hidden");
}

function savePeriodPredictSettings() {
  // 保存后要重绘日历，会重载当天表单；有未保存的修改时先让用户保存，避免丢失
  if (periodUnsaved) {
    showToast(t("periodPleaseSaveFirst"));
    return;
  }
  const { cycle, duration } = readPredictInputs();
  periodCycleLength = cycle;
  periodDuration = duration;
  chrome.storage.local.set({ periodCycleLength: cycle, periodDuration: duration }, () => {
    closePeriodPredictModal();
    renderPeriodCalendar(); // 重算横幅文案 + 日历上的预测高亮
    showToast(t("periodPredictSaved"));
  });
}

(function bindPeriodPredictSettings() {
  const modal = document.getElementById("periodPredictModal");
  const gear = document.getElementById("periodPredictSettingsBtn");
  if (gear) gear.addEventListener("click", openPeriodPredictModal);
  if (!modal) return;
  const closeBtn = document.getElementById("ppClose");
  const cancelBtn = document.getElementById("ppCancel");
  const saveBtn = document.getElementById("ppSave");
  const resetBtn = document.getElementById("ppReset");
  if (closeBtn) closeBtn.addEventListener("click", closePeriodPredictModal);
  if (cancelBtn) cancelBtn.addEventListener("click", closePeriodPredictModal);
  if (saveBtn) saveBtn.addEventListener("click", savePeriodPredictSettings);
  // 「恢复自动」= 清空两项并立即保存
  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      const cycleEl = document.getElementById("ppCycleInput");
      const durEl = document.getElementById("ppDurationInput");
      if (cycleEl) cycleEl.value = "";
      if (durEl) durEl.value = "";
      savePeriodPredictSettings();
    });
  }
  modal.addEventListener("click", (e) => { if (e.target === modal) closePeriodPredictModal(); });
  ["ppCycleInput", "ppDurationInput"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", updatePeriodPredictPreview);
  });
})();

// 初始化经期记录功能
function initPeriodTracker() {
  loadPeriodCycles(() => {
    renderPeriodCalendar();
    updatePeriodStats();
    renderPeriodBarChart();
    renderPeriodCycleTable();
    updatePeriodToggleBtn();
  });

  // 初始化按钮
  initPeriodMoodBtns();
  initPeriodPainSlider();
  initPeriodSymptomBtns();
  initPeriodFlowSlider();
  initPeriodBloodColorBtns();

  // 备注输入标记未保存
  const remarkInput = document.getElementById("periodRemarkInput");
  if (remarkInput) {
    remarkInput.addEventListener("input", markPeriodUnsaved);
  }

  // Tooltip 悬浮延迟处理（鼠标移到 tooltip 上不立即消失）
  const periodTooltipEl = document.getElementById("periodTooltip");
  if (periodTooltipEl) {
    periodTooltipEl.addEventListener("mouseenter", () => { clearTimeout(periodTooltipTimeout); });
    periodTooltipEl.addEventListener("mouseleave", () => { hidePeriodTooltip(); });
  }

  // 月份切换
  const prevBtn = document.getElementById("periodPrevMonth");
  const nextBtn = document.getElementById("periodNextMonth");
  if (prevBtn) {
    prevBtn.addEventListener("click", () => {
      periodCalendarMonth--;
      if (periodCalendarMonth < 0) { periodCalendarMonth = 11; periodCalendarYear--; }
      renderPeriodCalendar();
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener("click", () => {
      periodCalendarMonth++;
      if (periodCalendarMonth > 11) { periodCalendarMonth = 0; periodCalendarYear++; }
      renderPeriodCalendar();
    });
  }

  // 经期开关 Toggle（开始/结束经期，支持签到）
  const toggleInput = document.getElementById("periodToggleInput");
  if (toggleInput) {
    toggleInput.addEventListener("change", () => {
      if (periodUnsaved) {
        showToast(t("periodPleaseSaveFirst") || "请先保存当前修改");
        toggleInput.checked = !toggleInput.checked;
        return;
      }
      const active = getActivePeriod();
      if (toggleInput.checked) {
        // 开启经期（支持签到：优先用选中日期，否则用今天）
        if (!active) {
          const startDate = (selectedPeriodDate && !getCycleByDate(selectedPeriodDate))
            ? selectedPeriodDate
            : getToday();
          periodCycles.push({ startDate, endDate: null, days: {} });
          savePeriodCycles();
          updatePeriodToggleBtn();
          selectPeriodDate(startDate);
          showToast(t("toastPeriodRecorded"), undoToastOpts());
          clearPeriodUnsaved();
        }
      } else {
        // 关闭经期（需要确认）
        if (active) {
          showConfirm(t("periodEndConfirm"), () => {
            active.endDate = getToday();
            savePeriodCycles();
            updatePeriodToggleBtn();
            selectedPeriodDate = null;
            clearPeriodUnsaved();
          }, () => {
            toggleInput.checked = true;
          });
        }
      }
    });
  }

  // 保存心情/症状按钮（按天保存）
  const saveMoodBtn = document.getElementById("periodSaveMoodBtn");
  if (saveMoodBtn) {
    saveMoodBtn.addEventListener("click", () => {
      const dateToSave = selectedPeriodDate || getToday();
      const cycle = getCycleByDate(dateToSave);
      if (!cycle) {
        showToast(t("periodSelectDay") || "请先点击日历选择一个经期日期");
        return;
      }
      if (!cycle.days) cycle.days = {};
      cycle.days[dateToSave] = {
        mood: selectedMood >= 0 ? selectedMood : undefined,
        pain: selectedPain,
        symptoms: [...selectedSymptoms],
        flow: selectedFlow,
        bloodColor: selectedBloodColor >= 0 ? selectedBloodColor : undefined,
        remark: (document.getElementById("periodRemarkInput") || {}).value || ""
      };
      savePeriodCycles();
      clearPeriodUnsaved();
      renderPeriodCalendar(); // 重新渲染日历以显示心情 emoji
      showToast(t("periodDaySaved") || "该天记录已保存", undoToastOpts());
    });
  }
}

initPeriodTracker();

// ============ 数据可靠性：主数据 + 备份自愈 ============
// 写入主数据的同时写一份备份；主数据缺失时从备份恢复。
function persistRecords(key, data, cb, opts) {
  const write = () => {
    chrome.storage.local.set({ [key]: data }, () => {
      if (chrome.runtime.lastError) {
        console.error("[persist] 保存失败", key, chrome.runtime.lastError.message);
      } else {
        const bk = key + "Backup";
        chrome.storage.local.set({ [bk]: data });
      }
      if (typeof cb === "function") cb();
    });
  };
  // 数据迁移等内部写入不该进撤销栈
  if (opts && opts.skipUndo) return write();
  // 写之前读一次旧值压入撤销栈（Ctrl+Z 能回退到这次写入之前）
  chrome.storage.local.get([key], (cur) => {
    pushUndo(key, cur ? cur[key] : undefined, data);
    write();
  });
}

// 启动时若主数据缺失或为空，但有非空备份，则恢复（主数据为空时需用户确认，避免反复弹窗）
const restorePromptedThisSession = {};
const BACKUP_MODULE_NAMES = {
  mealRecords: "eatModule", drinkRecords: "drinkModule",
  poopRecords: "poopModule", peeRecords: "peeModule", periodCycles: "periodModule",
  todoRecords: "todoModule"
};
function restoreAllBackups(cb) {
  const keys = ["mealRecords", "poopRecords", "peeRecords", "periodCycles", "todoRecords"];
  const allKeys = keys.concat(keys.map(k => k + "Backup"));
  chrome.storage.local.get(allKeys, (data) => {
    keys.forEach(k => {
      const bk = data[k + "Backup"];
      const bkCount = bk ? (Array.isArray(bk) ? bk.length : Object.keys(bk).length) : 0;
      if (!bkCount) return;
      const main = data[k];
      const mainCount = main == null ? -1 : (Array.isArray(main) ? main.length : Object.keys(main).length);
      if (mainCount === -1) {
        chrome.storage.local.set({ [k]: bk }, () => console.warn("[backup] 已从备份恢复", k));
      } else if (mainCount === 0 && !restorePromptedThisSession[k]) {
        restorePromptedThisSession[k] = true;
        showConfirm(t("backupRestoreEmptyConfirm", { name: t(BACKUP_MODULE_NAMES[k] || k) }), () => {
          chrome.storage.local.set({ [k]: bk }, () => {
            console.warn("[backup] 用户确认后从备份恢复", k);
            location.reload();
          });
        });
      }
    });
    if (typeof cb === "function") cb();
  });
}

// ============ 数据导出/导入备份 ============
function exportBackup() {
  chrome.storage.local.get(null, (data) => {
    const backup = {
      version: 1,
      exportTime: new Date().toISOString(),
      data: data
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `daily-tracker-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(t("backupExportSuccess"));
  });
}

const BACKUP_RECORD_KEYS = ["mealRecords", "drinkRecords", "poopRecords", "peeRecords", "periodCycles", "todoRecords"];
function applyBackupData(payload, cb) {
  chrome.storage.local.get(null, (cur) => {
    Object.keys(payload).forEach(k => pushUndo(k, cur ? cur[k] : undefined, payload[k]));
    chrome.storage.local.set(payload, () => {
      showToast(t("backupImportSuccess"));
      setTimeout(() => location.reload(), 800);
    });
    if (typeof cb === "function") cb();
  });
}
function importBackup(file) {
  const reader = new FileReader();
  reader.onload = (e) => {
    try {
      const backup = JSON.parse(e.target.result);
      if (!backup.data || typeof backup.data !== "object") {
        showToast(t("backupImportInvalid"));
        return;
      }
      const summary = BACKUP_RECORD_KEYS.map(k => {
        const v = backup.data[k];
        if (!v) return null;
        const n = Array.isArray(v) ? v.length : Object.keys(v).reduce((s, d) => s + (Array.isArray(v[d]) ? v[d].length : 1), 0);
        return t(BACKUP_MODULE_NAMES[k]) + " " + n + t("itemCount");
      }).filter(Boolean).join("，");
      const modal = document.getElementById("backupImportModal");
      const msgEl = document.getElementById("backupImportMsg");
      if (!modal || !msgEl) {
        showConfirm(t("backupImportConfirm"), () => applyBackupData(backup.data));
        return;
      }
      msgEl.textContent = summary ? t("backupImportModeMsg", { summary }) : t("backupImportConfirm");
      const close = () => modal.classList.remove("show");
      const dataOnlyBtn = document.getElementById("backupImportDataOnly");
      const allBtn = document.getElementById("backupImportAll");
      const cancelBtn = document.getElementById("backupImportCancel");
      const newDataOnly = dataOnlyBtn.cloneNode(true);
      const newAll = allBtn.cloneNode(true);
      const newCancel = cancelBtn.cloneNode(true);
      dataOnlyBtn.parentNode.replaceChild(newDataOnly, dataOnlyBtn);
      allBtn.parentNode.replaceChild(newAll, allBtn);
      cancelBtn.parentNode.replaceChild(newCancel, cancelBtn);
      modal.classList.add("show");
      newDataOnly.addEventListener("click", () => {
        close();
        const payload = {};
        BACKUP_RECORD_KEYS.forEach(k => {
          if (backup.data.hasOwnProperty(k)) payload[k] = backup.data[k];
          if (backup.data.hasOwnProperty(k + "Backup")) payload[k + "Backup"] = backup.data[k + "Backup"];
        });
        applyBackupData(payload);
      });
      newAll.addEventListener("click", () => { close(); applyBackupData(backup.data); });
      newCancel.addEventListener("click", close);
      modal.onclick = (ev) => { if (ev.target === modal) close(); };
    } catch (err) {
      showToast(t("backupImportInvalid"));
    }
  };
  reader.readAsText(file);
}

const exportBtn = document.getElementById("exportBtn");
const importBtn = document.getElementById("importBtn");
const importFile = document.getElementById("importFile");
if (exportBtn) exportBtn.addEventListener("click", exportBackup);
if (importBtn) importBtn.addEventListener("click", () => importFile && importFile.click());
if (importFile) importFile.addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (file) importBackup(file);
  e.target.value = "";
});

// ==================== CSV 按模块导出 ====================
function exportCsv(module) {
  const keyMap = { eat: "mealRecords", drink: "drinkRecords", poop: "poopRecords", pee: "peeRecords", period: "periodCycles", todo: "todoRecords" };
  const key = keyMap[module];
  if (!key) return;
  chrome.storage.local.get([key], (data) => {
    const rec = data[key];
    let headers = [], rows = [];
    const esc = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;

    if (module === "eat") {
      const typeMap = currentLang === "en"
        ? { breakfast: "Breakfast", lunch: "Lunch", dinner: "Dinner", snack: "Snack" }
        : currentLang === "ja"
        ? { breakfast: "朝食", lunch: "昼食", dinner: "夕食", snack: "間食" }
        : currentLang === "ko"
        ? { breakfast: "아침", lunch: "점심", dinner: "저녁", snack: "간식" }
        : currentLang === "fr"
        ? { breakfast: "Petit-déjeuner", lunch: "Déjeuner", dinner: "Dîner", snack: "Encas" }
        : currentLang === "ru"
        ? { breakfast: "Завтрак", lunch: "Обед", dinner: "Ужин", snack: "Перекус" }
        : currentLang === "de"
        ? { breakfast: "Frühstück", lunch: "Mittag", dinner: "Abend", snack: "Snack" }
        : { breakfast: "早餐", lunch: "午餐", dinner: "晚餐", snack: "加餐" };
      headers = ["日期", "时间", "餐型", "评分", "饱腹度", "标签", "备注"];
      const records = rec || {};
      for (const d in records) (records[d] || []).forEach((m) => {
        rows.push([d, m.time || "", typeMap[m.type] || m.type || "", m.rating || "", m.fullness || "", (m.tags || []).join("/"), m.remark || ""]);
      });
    } else if (module === "drink") {
      headers = ["日期", "时间"];
      const records = rec || {};
      for (const d in records) (records[d] || []).forEach((r) => rows.push([d, r.time || ""]));
    } else if (module === "poop") {
      const amounts = t("poopAmounts") || [], colors = t("poopColors") || [], bristol = t("bristolTypes") || [];
      headers = ["日期", "时间", "Bristol类型", "排便量", "颜色", "备注", "是否补打卡"];
      const records = rec || {};
      for (const d in records) (records[d] || []).forEach((r) => {
        rows.push([d, r.time || "", r.bristolType ? (bristol[r.bristolType - 1] || r.bristolType) : "", r.amount ? (amounts[r.amount - 1] || "") : "", r.color ? (colors[r.color - 1] || "") : "", r.remark || "", r.isBackfill ? "是" : ""]);
      });
    } else if (module === "pee") {
      const amounts = t("peeAmounts") || [], colors = t("peeColors") || [];
      headers = ["日期", "时间", "尿量", "颜色", "备注", "是否补打卡"];
      const records = rec || {};
      for (const d in records) (records[d] || []).forEach((r) => {
        rows.push([d, r.time || "", r.amount ? (amounts[r.amount - 1] || "") : "", r.color ? (colors[r.color - 1] || "") : "", r.remark || "", r.isBackfill ? "是" : ""]);
      });
    } else if (module === "todo") {
      headers = ["日期", "事项", "状态"];
      const records = rec || {};
      for (const d in records) (records[d] || []).forEach((it) => {
        rows.push([d, it.text || "", it.done ? "已完成" : "未完成"]);
      });
    } else if (module === "period") {
      headers = ["开始日期", "结束日期", "持续天数", "周期长度"];
      const exportStats = getPeriodCyclesWithStats(rec || []);
      exportStats.forEach((s) => {
        const dur = s.duration !== null ? s.duration : "";
        const cyc = s.cycleLen !== null ? s.cycleLen : "";
        rows.push([s.cycle.startDate, s.cycle.endDate || "", dur, cyc]);
      });
    }

    if (rows.length === 0) { showToast(t("csvNoData")); return; }
    const csv = "﻿" + [headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))].join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    const nameMap = { eat: "meal", drink: "drink", poop: "poop", pee: "pee", period: "period" };
    a.download = `daily-tracker-${nameMap[module]}-${getToday()}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    showToast(t("csvExported"));
  });
}

const exportCsvBtn = document.getElementById("exportCsvBtn");
const csvChooser = document.getElementById("csvChooser");
const csvChooserClose = document.getElementById("csvChooserClose");
if (exportCsvBtn) exportCsvBtn.addEventListener("click", () => {
  if (csvChooser) csvChooser.style.display = csvChooser.style.display === "none" ? "block" : "none";
});
if (csvChooserClose) csvChooserClose.addEventListener("click", () => { if (csvChooser) csvChooser.style.display = "none"; });
if (csvChooser) csvChooser.querySelectorAll(".csv-mod-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    exportCsv(btn.dataset.mod);
    if (csvChooser) csvChooser.style.display = "none";
  });
});

// ==================== 全局键盘绑定：Enter 快速打卡 ====================
// 在当前 tab 按 Enter 触发该页主操作按钮，复用现有按钮逻辑。
// 防护：输入框内不拦截、任何弹窗/浮层打开时不拦截、喝水未运行给提示。

// 输入框内按 Enter 也触发打卡：给"备注框/文本输入"绑 Enter → 该页主按钮。
// 统一 helper，未来新增输入框只需 registerEnterCheckin(input, btn) 一次。
function registerEnterCheckin(input, btn) {
  if (!input || !btn) return;
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      btn.click();
    }
  });
}
// 备注框输入后按 Enter = 打卡（全局 handleGlobalEnter 在 INPUT 内会 return，这里单独补）
// 用 getElementById 取按钮，集中 ID 防写错
const _ENTER_BTN_IDS = {
  poop: "poopCheckinBtn",
  pee: "peeCheckinBtn",
  period: "periodSaveMoodBtn"
};
function _enterBtn(key) {
  const id = _ENTER_BTN_IDS[key] || key;
  const el = document.getElementById(id);
  if (!el) console.warn("[EnterCheckin] 按钮未找到:", id);
  return el;
}
registerEnterCheckin(poopRemarkInput, _enterBtn("poop"));
registerEnterCheckin(peeRemarkInput, _enterBtn("pee"));
registerEnterCheckin(document.getElementById("periodRemarkInput"), _enterBtn("period"));
console.log("[EnterCheckin] 已绑定 Enter→打卡 (poop/pee/period 备注框)");

function isAnyModalOpen() {
  const tagModal = document.getElementById("tagModal");
  const badgeModalOverlay = document.getElementById("badgeModalOverlay");
  const reminderModal = document.getElementById("reminderModal");
  return (
    (editModal && editModal.classList.contains("show")) ||
    (drinkEditOverlay && drinkEditOverlay.classList.contains("show")) ||
    (tagModal && tagModal.classList.contains("active")) ||
    (badgeModalOverlay && !badgeModalOverlay.classList.contains("hidden")) ||
    (sidebarPanel && sidebarPanel.classList.contains("open")) ||
    (reminderModal && reminderModal.classList.contains("show"))
  );
}

function handleGlobalEnter(e) {
  if (e.key !== "Enter") return;
  // 输入框 / 文本域 / 可编辑元素内不拦截，交给元素自身处理（如 mealInput 的 Enter 记录饮食、备注框换行）
  const el = e.target;
  if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
  // 焦点在按钮/链接/下拉等可交互元素时，Enter 与空格交给它自己处理，避免快捷键抢焦点
  if (el && el.closest && el.closest("button, a, select, [role='button']")) return;
  // 任何弹窗 / 浮层打开时不拦截，交给弹窗内部处理（如确认按钮）
  if (isAnyModalOpen()) return;
  switch (currentTab) {
    case "drink":
      if (!drinkBtn.disabled) {
        drinkBtn.click();
      } else {
        showToast(t("toastStartTimerFirst"));
      }
      break;
    case "poop":
      if (poopCheckinBtn) poopCheckinBtn.click();
      break;
    case "pee":
      if (peeCheckinBtn) peeCheckinBtn.click();
      break;
    case "period": {
      const saveMoodBtn = document.getElementById("periodSaveMoodBtn");
      if (saveMoodBtn) saveMoodBtn.click();
      break;
    }
    case "eat":
      if (addMealBtn) addMealBtn.click();
      break;
    case "todo": {
      const todoInput = document.getElementById("todoAddInput");
      if (todoInput) todoInput.focus();
      break;
    }
  }
}
document.addEventListener("keydown", handleGlobalEnter);




