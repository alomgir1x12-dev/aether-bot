const zlib = require("zlib");
const express = require("express");
const { initializeApp } = require("firebase/app");
const {
  getFirestore,
  doc,
  getDoc,
  getDocs,
  setDoc,
  collection,
  onSnapshot,
} = require("firebase/firestore");

// ===== FIREBASE CONFIG (DIRECT + OPTIONAL RENDER ENV OVERRIDE) =====
const firebaseConfig = {
  apiKey: process.env.FIREBASE_API_KEY || "AIzaSyDIzPEpZQwNw-xsz9oVdHsw8nabJOtGwpo",
  authDomain: process.env.FIREBASE_AUTH_DOMAIN || "clouds-mine.firebaseapp.com",
  projectId: process.env.FIREBASE_PROJECT_ID || "clouds-mine",
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET || "clouds-mine.firebasestorage.app",
  messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || "1077046321675",
  appId: process.env.FIREBASE_APP_ID || "1:1077046321675:web:4628e32081f10594cf9d0e",
  measurementId: process.env.FIREBASE_MEASUREMENT_ID || "G-DZDWS83Q6E",
};

const fbApp = initializeApp(firebaseConfig);
const db = getFirestore(fbApp);

const FIRESTORE_SETTINGS_REST_URL =
  `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/(default)/documents/config/settings`;

// ===== EXPRESS WEB SERVER + HEALTH ENDPOINT + KEEP-ALIVE =====
const app = express();
const startedAtMs = Date.now();
let lastSuccessfulPollAtMs = Date.now();
let lastDeviceSyncAtMs = Date.now();
let remindersSentCount = 0;
let broadcastsCompletedCount = 0;
const activeBroadcastIds = new Set();
let isCheckingReminders = false;
const failedReminderUntil = new Map(); // lockKey -> timestamp

app.get("/", (req, res) => {
  const pollAgoSec = Math.floor((Date.now() - lastSuccessfulPollAtMs) / 1000);
  res.send(`Cloud Miners Bot is Online ✅ | Token: ${botToken ? "YES" : "NO"} | Last Poll: ${pollAgoSec}s ago`);
});

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    tokenLoaded: Boolean(botToken),
    uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
    lastPollAgoSec: Math.floor((Date.now() - lastSuccessfulPollAtMs) / 1000),
    devicesCached: devicesCache.size,
    lastDeviceSyncAgoSec: Math.floor((Date.now() - lastDeviceSyncAtMs) / 1000),
    remindersSentCount,
    broadcastsCompletedCount,
    activeBroadcasts: activeBroadcastIds.size,
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Web Server Live on Port ${PORT}`);
});

// Gentle self-ping every 4 minutes (for real 24/7 uptime on Render Free, also add UptimeRobot / cron-job.org every 5 min)
setInterval(() => {
  const host = process.env.RENDER_EXTERNAL_HOSTNAME;
  const url = process.env.RENDER_EXTERNAL_URL || (host ? `https://${host}` : null);
  if (url) {
    fetch(url, { signal: AbortSignal.timeout(10000) })
      .then(() => console.log("Ping OK - Bot Jagroto ✅"))
      .catch(() => console.log("Ping Fail"));
  }
}, 4 * 60 * 1000);
// ===== PING SES =====

// ===== BOT STATE =====
let botToken = (process.env.BOT_TOKEN || "").trim();
const DEFAULT_WEB_APP_URL = "https://cloudsminers.netlify.app/";
let webAppBaseUrl = (process.env.WEB_APP_URL || DEFAULT_WEB_APP_URL).trim();
let payChannelUrl = "https://t.me/Cloud_Miners_Pay";
let botUsername = "Cloud_Miners_bot";

let lastUpdateId = 0;
let pollingToken = "";
let devicesCache = new Map();
let sendingReminderFor = new Set();

if (botToken) {
  console.log("✅ Bot Token loaded from ENV (BOT_TOKEN).");
}

function applyToken(nextToken, source) {
  const clean = String(nextToken || "").trim();
  if (!clean) return;
  if (clean !== botToken) {
    botToken = clean;
    lastUpdateId = 0; // reset offset cleanly for new token
    console.log(`✅ Bot Token loaded/updated from ${source}!`);
  }
}

async function tgCall(method, payload) {
  if (!botToken) return null;
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null;
  }
}

function normalizeWebAppUrl(raw) {
  const clean = String(raw || "").trim();
  if (!clean.startsWith("https://") || clean.includes("t.me/")) return DEFAULT_WEB_APP_URL;
  // Ensure root origin URL ends with "/" to avoid redirect delay on open
  try {
    const u = new URL(clean);
    if (!u.pathname || u.pathname === "") u.pathname = "/";
    return u.toString();
  } catch (_) {
    return DEFAULT_WEB_APP_URL;
  }
}

function buildMiniAppButton(text, startParam) {
  const cleanBase = normalizeWebAppUrl(webAppBaseUrl);
  const sep = cleanBase.includes("?") ? "&" : "?";
  const targetUrl = startParam
    ? `${cleanBase}${sep}startapp=${encodeURIComponent(startParam)}`
    : cleanBase;
  // Direct web_app URL opens instantly inside Telegram (no t.me redirect, no copyable URL on long-press)
  return { text, web_app: { url: targetUrl } };
}

// ===== 1) LOAD TOKEN FROM FIRESTORE (SDK + REST FALLBACK) =====
let baseMiningYield = 70;
let levelStepMultiplier = 0.3;

function applySettingsData(data, source) {
  if (!data || typeof data !== "object") return;
  if (data.botToken) applyToken(data.botToken, source);
  if (data.webAppUrl && String(data.webAppUrl).trim().startsWith("https://") && !String(data.webAppUrl).includes("t.me/")) {
    webAppBaseUrl = normalizeWebAppUrl(data.webAppUrl);
  }
  if (data.payChannelUrl && String(data.payChannelUrl).trim()) {
    payChannelUrl = String(data.payChannelUrl).trim();
  }
  if (data.baseMiningYield !== undefined && Number(data.baseMiningYield) > 0) {
    baseMiningYield = Number(data.baseMiningYield);
  }
  if (data.levelStepMultiplier !== undefined && Number(data.levelStepMultiplier) >= 0) {
    levelStepMultiplier = Number(data.levelStepMultiplier);
  }
}

function computeUserMiningReward(st) {
  const lvl = Math.max(1, Number((st && st.level) || 1));
  const mult = Number((1 + (lvl - 1) * levelStepMultiplier).toFixed(2));
  const amount = Number((baseMiningYield * mult).toFixed(2));
  return { level: lvl, mult, amount, formatted: amount.toFixed(2) };
}

async function fetchSettingsViaRest() {
  try {
    const res = await fetch(FIRESTORE_SETTINGS_REST_URL);
    if (!res.ok) {
      const errTxt = await res.text();
      console.error(`❌ Firestore REST error (${res.status}):`, errTxt.slice(0, 200));
      return false;
    }
    const json = await res.json();
    const fields = (json && json.fields) || {};
    const parsed = {
      botToken: fields.botToken && fields.botToken.stringValue ? fields.botToken.stringValue : "",
      webAppUrl: fields.webAppUrl && fields.webAppUrl.stringValue ? fields.webAppUrl.stringValue : "",
      payChannelUrl: fields.payChannelUrl && fields.payChannelUrl.stringValue ? fields.payChannelUrl.stringValue : "",
    };
    if (parsed.botToken) {
      applySettingsData(parsed, "Firestore REST API");
      return true;
    }
    console.warn("⚠️ Firestore config/settings found, but botToken field is empty.");
    return false;
  } catch (err) {
    console.error("❌ Firestore REST fetch failed:", err.message);
    return false;
  }
}

async function loadInitialSettings() {
  try {
    const snap = await getDoc(doc(db, "config", "settings"));
    if (snap.exists()) {
      const data = snap.data() || {};
      applySettingsData(data, "Firestore SDK");
      if (!data.botToken) {
        console.warn("⚠️ Admin config/settings has no botToken yet. Trying REST...");
        await fetchSettingsViaRest();
      }
      return;
    }
    console.warn("⚠️ config/settings document does not exist yet.");
  } catch (err) {
    console.error("❌ Firestore SDK initial load error:", err.code || "", err.message);
    await fetchSettingsViaRest();
  }
}

function watchAdminSettings() {
  const settingsRef = doc(db, "config", "settings");
  onSnapshot(
    settingsRef,
    (snap) => {
      if (!snap.exists()) return;
      applySettingsData(snap.data() || {}, "Firestore SDK (live)");
    },
    (err) => {
      console.error("❌ Config snapshot error:", err.code || "", err.message);
    }
  );
  // Extra safety: re-check REST every 10s so token updates always arrive
  setInterval(fetchSettingsViaRest, 5 * 60 * 1000);
}

// ===== 2) /START WELCOME MESSAGE HANDLER =====
async function handleIncomingUpdate(update) {
  const msg = update && update.message;
  if (!msg || !msg.text || !msg.chat || !msg.chat.id) return;
  const chatId = msg.chat.id;
  const text = String(msg.text).trim();
  if (/^\/start(?:@[A-Za-z0-9_]+)?(\s|$)/i.test(text)) {
    const parts = text.split(/\s+/);
    const rawParam = parts[1] ? parts[1].trim() : "";
    let startParam = "mining";
    if (/^ref_\d+$/i.test(rawParam)) {
      const refId = rawParam.slice(4);
      // Prevent self-referral
      if (refId && refId !== String(chatId)) {
        startParam = "ref_" + refId;
        console.log(`👥 Referral start detected: user ${chatId} invited by ${refId}`);
      }
    } else if (rawParam) {
      startParam = rawParam;
    }
    const firstName = (msg.from && msg.from.first_name) || "Miner";
    const welcomeText = [
      `☁️ <b>Welcome to Cloud Miners!</b>`,
      ``,
      `👋 Hello <b>${firstName}</b>`,
      ``,
      `🪙 Mine the clouds, earn <b>Cloud CREDIT</b>, invite friends, and withdraw real <b>USDT</b>!`,
      ``,
      `🎮 <b>How it works:</b>`,
      ``,
      `• ⛏️ Mine Cloud CREDIT every <b>2h 20m</b>`,
      ``,
      `• 🎯 Complete tasks &amp; ad missions to earn more`,
      ``,
      `• ⬆️ Upgrade your node level for bigger rewards`,
      ``,
      `• 👥 Invite friends: Earn <b>100 CREDIT</b> + <b>5% lifetime commission</b>`,
      ``,
      `• 💸 Withdraw directly as <b>USDT (BEP20)</b>`,
      ``,
      `💱 Convert Cloud CREDIT ➜ <b>USDT</b>`,
      ``,
      `👇 Tap the button below to start mining!`,
    ].join("\n");
    const startMarkup = {
      inline_keyboard: [
        [buildMiniAppButton("☁ Start Cloud Mining", startParam)],
        [{ text: "🌐 Community / Pay Channel", url: payChannelUrl }],
      ],
    };
    const welcomePng = generateWelcomeShowcasePng();
    let startRes = await tgSendPhotoBuffer(chatId, welcomePng, welcomeText, startMarkup, "cloud-miners-welcome.png");
    if (!startRes || !startRes.ok) {
      await tgCall("sendMessage", {
        chat_id: chatId,
        text: welcomeText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: startMarkup,
      });
    }
  }
}

async function pollTelegramUpdates() {
  while (true) {
    if (!botToken) {
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    const activeToken = botToken;
    if (pollingToken !== activeToken) {
      pollingToken = activeToken;
      try {
        await fetch(`https://api.telegram.org/bot${activeToken}/deleteWebhook?drop_pending_updates=false`, {
          signal: AbortSignal.timeout(10000),
        });
      } catch (_) {}
      console.log("🚀 Telegram polling started (webhook cleared)!");
    }
    try {
      const res = await fetch(
        `https://api.telegram.org/bot${activeToken}/getUpdates?offset=${lastUpdateId + 1}&timeout=25&allowed_updates=${encodeURIComponent(JSON.stringify(["message"]))}`,
        { signal: AbortSignal.timeout(35000) }
      );
      if (res.ok) {
        lastSuccessfulPollAtMs = Date.now();
        const data = await res.json();
        if (data && data.ok && Array.isArray(data.result)) {
          for (const upd of data.result) {
            if (upd.update_id > lastUpdateId) lastUpdateId = upd.update_id;
            // Handle concurrently so multiple users get instant replies without waiting
            handleIncomingUpdate(upd).catch(() => {});
          }
        }
      } else {
        const errTxt = await res.text();
        console.error(`❌ Telegram getUpdates error (${res.status}):`, errTxt.slice(0, 180));
        await new Promise((r) => setTimeout(r, 2000));
      }
    } catch (err) {
      console.warn("⚠️ getUpdates timeout/retry:", err && err.name ? err.name : "network");
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

// ===== 3) REALTIME DEVICES CACHE + 60s BACKUP SYNC + 2-SECOND MINING CLAIM REMINDER =====
let unsubDevices = null;

function watchDevices() {
  if (typeof unsubDevices === "function") {
    try { unsubDevices(); } catch (_) {}
  }
  const devicesCol = collection(db, "devices");
  unsubDevices = onSnapshot(
    devicesCol,
    (snap) => {
      lastDeviceSyncAtMs = Date.now();
      snap.docChanges().forEach((change) => {
        if (change.type === "removed") devicesCache.delete(change.doc.id);
        else devicesCache.set(change.doc.id, change.doc.data() || {});
      });
    },
    (err) => {
      console.error("❌ Devices snapshot error:", err.code || "", err.message);
      // Auto re-attach listener after 5s if Firestore stream disconnects
      setTimeout(watchDevices, 5000);
    }
  );
}

// Backup full refresh every 60s in case WebChannel silently stalls on Render
async function syncDevicesBackup() {
  try {
    const snap = await getDocs(collection(db, "devices"));
    lastDeviceSyncAtMs = Date.now();
    const freshIds = new Set();
    snap.forEach((d) => {
      freshIds.add(d.id);
      devicesCache.set(d.id, d.data() || {});
    });
    for (const oldId of devicesCache.keys()) {
      if (!freshIds.has(oldId)) devicesCache.delete(oldId);
    }
  } catch (err) {
    console.warn("⚠️ Devices backup sync failed:", err && err.message ? err.message : "unknown");
  }
}

async function tgCallDetailed(method, payload) {
  if (!botToken) return { ok: false, status: 0, description: "no_token" };
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    const json = await res.json().catch(() => null);
    if (res.ok && json && json.ok) return { ok: true, status: res.status, result: json.result };
    return { ok: false, status: res.status, description: (json && json.description) || `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, status: 0, description: err && err.message ? err.message : "network_error" };
  }
}

async function sendReminderForDevice(deviceId, devData, sessionEnd, targetChatId) {
  const lockKey = `${deviceId}_${sessionEnd}`;
  sendingReminderFor.add(lockKey);
  try {
    const rewardInfo = computeUserMiningReward(devData && devData.state);
    const reminderText = [
      `🔔 <b>CLOUD MINERS — Mining FULL (100%)!</b>`,
      ``,
      `✅ Your <b>2h 20m</b> mining cycle is complete!`,
      `💰 Ready to Claim: <b>+${rewardInfo.formatted} CREDIT</b>`,
      `⚡ Node Level: <b>LVL ${rewardInfo.level}</b> (${rewardInfo.mult.toFixed(2)}x boost)`,
      ``,
      `Claim now to auto-start your next cycle!`,
    ].join("\n");
    const remMarkup = {
      inline_keyboard: [[buildMiniAppButton(`☁ Claim +${rewardInfo.formatted} CREDIT`, "mining")]],
    };
    const remPng = generateMiningFullPng(rewardInfo.formatted, rewardInfo.level);
    let sent = await tgSendPhotoBuffer(targetChatId, remPng, reminderText, remMarkup, "mining-full.png");
    if (!sent || !sent.ok) {
      sent = await tgCallDetailed("sendMessage", {
        chat_id: targetChatId,
        text: reminderText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: remMarkup,
      });
    }
    if (sent.ok) {
      devData.claimReminderSentForEnd = sessionEnd;
      remindersSentCount++;
      failedReminderUntil.delete(lockKey);
      await setDoc(doc(db, "devices", deviceId), { claimReminderSentForEnd: sessionEnd }, { merge: true });
      console.log(`🔔 Claim reminder sent to ${targetChatId} (device ${deviceId})`);
    } else if (sent.status === 403 || /blocked|deactivated|chat not found/i.test(sent.description || "")) {
      // User blocked bot / deleted chat — mark sent so we never spam retries
      devData.claimReminderSentForEnd = sessionEnd;
      await setDoc(doc(db, "devices", deviceId), { claimReminderSentForEnd: sessionEnd }, { merge: true }).catch(() => {});
      console.warn(`⏭️ Skipped reminder for ${targetChatId}: ${sent.description}`);
    } else {
      // Temporary failure — retry after 5 minutes
      failedReminderUntil.set(lockKey, Date.now() + 5 * 60 * 1000);
      console.warn(`⚠️ Reminder retry later for ${targetChatId}: ${sent.description}`);
    }
  } catch (err) {
    failedReminderUntil.set(lockKey, Date.now() + 5 * 60 * 1000);
    console.error("Reminder send error:", err && err.message ? err.message : err);
  } finally {
    sendingReminderFor.delete(lockKey);
  }
}

async function checkMiningReminders() {
  if (!botToken || isCheckingReminders) return;
  isCheckingReminders = true;
  try {
    const now = Date.now();
    for (const [deviceId, devData] of devicesCache.entries()) {
      const st = devData && devData.state;
      if (!st) continue;
      const sessionState = String(st.sessionState || "");
      const sessionEnd = Number(st.sessionEnd || 0);
      const alreadySentForEnd = Number(devData.claimReminderSentForEnd || st.claimReminderSentForEnd || 0);
      const lockKey = `${deviceId}_${sessionEnd}`;

      if (
        (sessionState === "RUNNING" || sessionState === "CLAIMABLE") &&
        sessionEnd > 0 &&
        now >= sessionEnd &&
        alreadySentForEnd !== sessionEnd &&
        !sendingReminderFor.has(lockKey)
      ) {
        const retryAt = failedReminderUntil.get(lockKey) || 0;
        if (now < retryAt) continue;

        const targetChatId = String(
          devData.primaryChatId ||
          st.primaryChatId ||
          devData.chatId ||
          (Array.isArray(devData.chatIds) ? devData.chatIds[0] : "") ||
          ""
        ).trim();
        if (!targetChatId || !/^\d+$/.test(targetChatId)) continue;

        // Fire concurrently so one user's slow request never delays others
        sendReminderForDevice(deviceId, devData, sessionEnd, targetChatId).catch(() => {});
      }
    }
  } finally {
    isCheckingReminders = false;
  }
}

// Always check every 2 seconds for instant completion notifications
setInterval(checkMiningReminders, 2000);
// Full Firestore backup sync every 60 seconds so cache never goes stale
setInterval(syncDevicesBackup, 60 * 1000);

// Every 5 minutes: check for newly joined users and make sure every chatId is saved in users/{chatId}
async function syncNewUsersEvery5Min() {
  try {
    const [devSnap, userSnap] = await Promise.all([
      getDocs(collection(db, "devices")),
      getDocs(collection(db, "users")),
    ]);
    const savedUserIds = new Set();
    userSnap.forEach((docItem) => {
      savedUserIds.add(String(docItem.id).trim());
    });

    const newUsers = [];
    devSnap.forEach((docItem) => {
      const d = docItem.data() || {};
      const cid = String(d.chatId || "").trim();
      if (!/^\d+$/.test(cid)) return;
      if (!savedUserIds.has(cid)) {
        savedUserIds.add(cid);
        newUsers.push({
          chatId: cid,
          name: String(d.name || d.operatorName || "Miner").trim() || "Miner",
          deviceId: String(docItem.id || ""),
          lastSeenMs: Number(d.lastSeenMs || d.updatedAtMs || Date.now()),
        });
      }
    });

    if (newUsers.length > 0) {
      const BATCH = 20;
      for (let i = 0; i < newUsers.length; i += BATCH) {
        const chunk = newUsers.slice(i, i + BATCH);
        await Promise.all(
          chunk.map((u) =>
            setDoc(doc(db, "users", u.chatId), {
              chatId: u.chatId,
              name: u.name,
              deviceId: u.deviceId,
              lastSeenMs: u.lastSeenMs,
              syncedAtMs: Date.now(),
              syncedByBot: true,
            }, { merge: true }).catch(() => {})
          )
        );
      }
      console.log(`🆕 5-min user sync: saved ${newUsers.length} new user(s) to Firestore`);
    }
  } catch (err) {
    console.warn("⚠️ 5-min user sync failed:", err && err.message ? err.message : "unknown");
  }
}

setInterval(syncNewUsersEvery5Min, 5 * 60 * 1000);


// ===== 4) REALTIME INSTANT BROADCAST WORKER (RENDER SERVER -> ALL USERS) =====
let unsubBroadcasts = null;

async function collectAllBroadcastRecipients() {
  const map = new Map(); // chatId -> name
  const [uSnap, dSnap] = await Promise.allSettled([
    getDocs(collection(db, "users")),
    getDocs(collection(db, "devices")),
  ]);
  if (uSnap.status === "fulfilled") {
    uSnap.value.forEach((docItem) => {
      const data = docItem.data() || {};
      const cid = String(data.chatId || docItem.id || "").trim();
      if (/^\d+$/.test(cid)) {
        const name = String(data.name || data.username || (data.state && data.state.name) || "Operator").trim();
        map.set(cid, name);
      }
    });
  }
  if (dSnap.status === "fulfilled") {
    dSnap.value.forEach((docItem) => {
      const data = docItem.data() || {};
      const st = data.state || {};
      const cids = [];
      if (data.primaryChatId) cids.push(data.primaryChatId);
      if (st.primaryChatId) cids.push(st.primaryChatId);
      if (data.chatId) cids.push(data.chatId);
      if (Array.isArray(data.chatIds)) cids.push(...data.chatIds);
      cids.forEach((raw) => {
        const cid = String(raw || "").trim();
        if (/^\d+$/.test(cid) && !map.has(cid)) {
          map.set(cid, String(data.name || st.name || "Operator").trim());
        }
      });
    });
  }
  return Array.from(map.entries()).map(([chatId, name]) => ({ chatId, name }));
}

async function processBroadcastJob(jobId, jobData) {
  if (!botToken || activeBroadcastIds.has(jobId)) return;
  activeBroadcastIds.add(jobId);
  const jobRef = doc(db, "broadcasts", jobId);

  try {
    const messageText = String((jobData && jobData.message) || "").trim();
    if (!messageText) {
      await setDoc(jobRef, { status: "FAILED", error: "Empty message", finishedAtMs: Date.now() }, { merge: true });
      return;
    }

    const recipients = await collectAllBroadcastRecipients();
    const totalUsers = recipients.length;

    await setDoc(jobRef, {
      status: "SENDING",
      startedAtMs: Date.now(),
      totalUsers,
      sentCount: 0,
      failedCount: 0,
      sentUsers: [],
      failedUsers: [],
    }, { merge: true });

    const btnText = String((jobData && jobData.buttonText) || "").trim();
    const btnUrl = String((jobData && jobData.buttonUrl) || "").trim();
    const useMiniApp = Boolean(jobData && jobData.useMiniAppButton);

    let replyMarkup = undefined;
    if (useMiniApp) {
      replyMarkup = { inline_keyboard: [[buildMiniAppButton(btnText || "☁ Open Cloud Miners", "mining")]] };
    } else if (btnText && /^https?:\/\//i.test(btnUrl)) {
      replyMarkup = { inline_keyboard: [[{ text: btnText, url: btnUrl }]] };
    }

    let sentCount = 0;
    let failedCount = 0;
    const sentUsers = [];
    const failedUsers = [];
    const BATCH_SIZE = 25; // Fast concurrent speed (under Telegram ~30 msg/sec global limit)

    for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
      const batch = recipients.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(async (u) => {
          const payload = {
            chat_id: u.chatId,
            text: messageText,
            parse_mode: "HTML",
            disable_web_page_preview: true,
          };
          if (replyMarkup) payload.reply_markup = replyMarkup;

          let res = await tgCallDetailed("sendMessage", payload);
          // Handle Telegram 429 rate limit automatically once
          if (!res.ok && res.status === 429) {
            await new Promise((r) => setTimeout(r, 1500));
            res = await tgCallDetailed("sendMessage", payload);
          }

          if (res.ok) {
            sentCount++;
            if (sentUsers.length < 400) sentUsers.push({ chatId: u.chatId, name: u.name });
          } else {
            failedCount++;
            if (failedUsers.length < 400) {
              failedUsers.push({
                chatId: u.chatId,
                name: u.name,
                reason: String(res.description || "Failed").slice(0, 60),
              });
            }
          }
        })
      );

      // Update live delivery progress in background so it never stalls the next batch
      setDoc(jobRef, {
        status: "SENDING",
        totalUsers,
        sentCount,
        failedCount,
        sentUsers,
        failedUsers,
        updatedAtMs: Date.now(),
      }, { merge: true }).catch(() => {});

      // Minimal pause between batches for fast delivery within Telegram rate limits
      if (i + BATCH_SIZE < recipients.length) {
        await new Promise((r) => setTimeout(r, 600));
      }
    }

    await setDoc(jobRef, {
      status: "COMPLETED",
      totalUsers,
      sentCount,
      failedCount,
      sentUsers,
      failedUsers,
      finishedAtMs: Date.now(),
    }, { merge: true });
    broadcastsCompletedCount++;
    console.log(`📢 Broadcast ${jobId} COMPLETED: ${sentCount}/${totalUsers} sent, ${failedCount} failed.`);
  } catch (err) {
    console.error("Broadcast job error:", err && err.message ? err.message : err);
    await setDoc(jobRef, {
      status: "FAILED",
      error: String(err && err.message ? err.message : "Error").slice(0, 120),
      finishedAtMs: Date.now(),
    }, { merge: true }).catch(() => {});
  } finally {
    activeBroadcastIds.delete(jobId);
  }
}

function watchBroadcasts() {
  if (typeof unsubBroadcasts === "function") {
    try { unsubBroadcasts(); } catch (_) {}
  }
  unsubBroadcasts = onSnapshot(
    collection(db, "broadcasts"),
    (snap) => {
      snap.forEach((docItem) => {
        const d = docItem.data() || {};
        if (d.status === "QUEUED" && !activeBroadcastIds.has(docItem.id)) {
          processBroadcastJob(docItem.id, d).catch(() => {});
        }
      });
    },
    (err) => {
      console.error("❌ Broadcast snapshot error:", err.code || "", err.message);
      setTimeout(watchBroadcasts, 5000);
    }
  );
}

// Backup check every 5s in case snapshot drops
async function checkQueuedBroadcastsBackup() {
  if (!botToken) return;
  try {
    const snap = await getDocs(collection(db, "broadcasts"));
    snap.forEach((docItem) => {
      const d = docItem.data() || {};
      if (d.status === "QUEUED" && !activeBroadcastIds.has(docItem.id)) {
        processBroadcastJob(docItem.id, d).catch(() => {});
      }
    });
  } catch (_) {}
}

setInterval(checkQueuedBroadcastsBackup, 5000);


// ===== 5) REALTIME 3-DIGIT HUMAN VERIFY OTP WORKER (PURE NODE PNG CARD) =====
const activeOtpIds = new Set();
let unsubOtp = null;

const OTP_CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  OTP_CRC_TABLE[i] = c >>> 0;
}
function otpCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = OTP_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function otpPngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(otpCrc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
const OTP_SEG_DEF = {
  "0": [[0.2,0.08,0.8,0.08],[0.8,0.08,0.8,0.92],[0.8,0.92,0.2,0.92],[0.2,0.92,0.2,0.08]],
  "1": [[0.32,0.22,0.52,0.08],[0.52,0.08,0.52,0.92],[0.28,0.92,0.76,0.92]],
  "2": [[0.2,0.2,0.3,0.08],[0.3,0.08,0.72,0.08],[0.72,0.08,0.82,0.22],[0.82,0.22,0.8,0.38],[0.8,0.38,0.18,0.92],[0.18,0.92,0.82,0.92]],
  "3": [[0.2,0.12,0.72,0.08],[0.72,0.08,0.82,0.28],[0.82,0.28,0.68,0.48],[0.38,0.48,0.68,0.48],[0.68,0.48,0.84,0.68],[0.84,0.68,0.74,0.92],[0.74,0.92,0.18,0.90]],
  "4": [[0.68,0.08,0.14,0.62],[0.14,0.62,0.88,0.62],[0.68,0.08,0.68,0.92]],
  "5": [[0.8,0.08,0.22,0.08],[0.22,0.08,0.18,0.46],[0.18,0.46,0.72,0.46],[0.72,0.46,0.84,0.64],[0.84,0.64,0.74,0.92],[0.74,0.92,0.18,0.90]],
  "6": [[0.76,0.12,0.32,0.08],[0.32,0.08,0.18,0.35],[0.18,0.35,0.18,0.78],[0.18,0.78,0.34,0.92],[0.34,0.92,0.72,0.92],[0.72,0.92,0.84,0.72],[0.84,0.72,0.72,0.50],[0.72,0.50,0.20,0.50]],
  "7": [[0.18,0.08,0.84,0.08],[0.84,0.08,0.36,0.92]],
  "8": [[0.3,0.08,0.7,0.08],[0.7,0.08,0.82,0.28],[0.82,0.28,0.7,0.48],[0.3,0.48,0.7,0.48],[0.3,0.48,0.18,0.28],[0.18,0.28,0.3,0.08],[0.3,0.48,0.16,0.70],[0.16,0.70,0.3,0.92],[0.3,0.92,0.7,0.92],[0.7,0.92,0.84,0.70],[0.84,0.70,0.7,0.48]],
  "9": [[0.24,0.90,0.68,0.92],[0.68,0.92,0.82,0.65],[0.82,0.65,0.82,0.22],[0.82,0.22,0.66,0.08],[0.66,0.08,0.28,0.08],[0.28,0.08,0.16,0.28],[0.16,0.28,0.28,0.50],[0.28,0.50,0.80,0.50]],
  "O": [[0.22,0.1,0.78,0.1],[0.78,0.1,0.82,0.9],[0.78,0.9,0.22,0.9],[0.22,0.9,0.18,0.1]],
  "T": [[0.12,0.1,0.88,0.1],[0.5,0.1,0.5,0.9]],
  "P": [[0.2,0.9,0.2,0.1],[0.2,0.1,0.76,0.1],[0.76,0.1,0.82,0.32],[0.82,0.32,0.76,0.52],[0.76,0.52,0.2,0.52]],
  "-": [[0.22,0.52,0.78,0.52]],
};
function otpDistToSeg(px, py, x1, y1, x2, y2) {
  const vx = x2 - x1, vy = y2 - y1;
  const wx = px - x1, wy = py - y1;
  const c1 = wx * vx + wy * vy;
  if (c1 <= 0) return Math.hypot(px - x1, py - y1);
  const c2 = vx * vx + vy * vy;
  if (c2 <= c1) return Math.hypot(px - x2, py - y2);
  const t = c1 / c2;
  return Math.hypot(px - (x1 + t * vx), py - (y1 + t * vy));
}
const otpPngCache = new Map();
function generateOtpCardPng(codeStr) {
  const cacheKey = String(codeStr || "");
  if (otpPngCache.has(cacheKey)) return otpPngCache.get(cacheKey);
  const W = 640, H = 280;
  const rgba = Buffer.alloc(W * H * 4);
  const radius = 28;
  for (let y = 0; y < H; y++) {
    const ty = y / H;
    for (let x = 0; x < W; x++) {
      const tx = x / W;
      let dx = 0, dy = 0;
      if (x < radius) dx = radius - x;
      else if (x >= W - radius) dx = x - (W - radius - 1);
      if (y < radius) dy = radius - y;
      else if (y >= H - radius) dy = y - (H - radius - 1);
      const cdist = Math.hypot(dx, dy);
      const idx = (y * W + x) * 4;
      if (cdist > radius + 0.5) {
        rgba[idx] = 6; rgba[idx + 1] = 16; rgba[idx + 2] = 32; rgba[idx + 3] = 255;
        continue;
      }
      let r = 6 + tx * 20 + ty * 10;
      let g = 98 + tx * 66 + ty * 34;
      let b = 186 + tx * 42 - ty * 8;
      const w1 = Math.sin(tx * Math.PI * 2.1 + 0.3) * 24 + 92;
      const w2 = Math.cos(tx * Math.PI * 1.7 - 0.6) * 22 + 206;
      const wd1 = Math.max(0, 1 - Math.abs(y - w1) / 2.2);
      const wd2 = Math.max(0, 1 - Math.abs(y - w2) / 2.0);
      r += (wd1 + wd2) * 32; g += (wd1 + wd2) * 38; b += (wd1 + wd2) * 42;
      const spot = Math.max(0, 1 - Math.hypot((x - W / 2) / 230, (y - H * 0.57) / 115));
      r += spot * 44; g += spot * 56; b += spot * 52;
      const edgeDist = Math.min(x, y, W - 1 - x, H - 1 - y);
      if (edgeDist >= 10 && edgeDist <= 12.2 && cdist <= radius - 9) {
        r += 70; g += 88; b += 92;
      }
      rgba[idx] = Math.min(255, Math.max(0, Math.round(r)));
      rgba[idx + 1] = Math.min(255, Math.max(0, Math.round(g)));
      rgba[idx + 2] = Math.min(255, Math.max(0, Math.round(b)));
      rgba[idx + 3] = 255;
    }
  }
  function blendPixel(x, y, r, g, b, a) {
    if (x < 0 || x >= W || y < 0 || y >= H || a <= 0) return;
    const i = (y * W + x) * 4;
    const sa = Math.min(1, a), da = 1 - sa;
    rgba[i] = Math.round(r * sa + rgba[i] * da);
    rgba[i + 1] = Math.round(g * sa + rgba[i + 1] * da);
    rgba[i + 2] = Math.round(b * sa + rgba[i + 2] * da);
    rgba[i + 3] = 255;
  }
  const cloudParts = [[62, 54, 15], [82, 44, 19], [103, 54, 14]];
  for (let y = 22; y <= 72; y++) {
    for (let x = 42; x <= 122; x++) {
      let inside = false;
      for (const [cx, cy, rad] of cloudParts) {
        if (Math.hypot(x - cx, y - cy) <= rad) { inside = true; break; }
      }
      if (!inside && x >= 62 && x <= 103 && y >= 50 && y <= 68) inside = true;
      if (inside) blendPixel(x, y, 240, 250, 255, 0.96);
    }
  }
  function drawSmoothText(text, startX, startY, cw, ch, gap, thickness, r, g, b, glowSize) {
    for (let ci = 0; ci < text.length; ci++) {
      const segs = OTP_SEG_DEF[text[ci]];
      if (!segs) continue;
      const ox = startX + ci * (cw + gap);
      const pad = Math.ceil(thickness + glowSize + 4);
      const minX = Math.max(0, Math.floor(ox - pad));
      const maxX = Math.min(W - 1, Math.ceil(ox + cw + pad));
      const minY = Math.max(0, Math.floor(startY - pad));
      const maxY = Math.min(H - 1, Math.ceil(startY + ch + pad));
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          let best = 1e9;
          for (const [x1, y1, x2, y2] of segs) {
            const d = otpDistToSeg(x, y, ox + x1 * cw, startY + y1 * ch, ox + x2 * cw, startY + y2 * ch);
            if (d < best) best = d;
          }
          if (best <= thickness + 1.2) {
            const aa = Math.max(0, Math.min(1, (thickness + 0.9 - best) / 1.4));
            blendPixel(x, y, r, g, b, aa);
          } else if (glowSize > 0 && best <= thickness + glowSize) {
            const ga = Math.pow(1 - (best - thickness) / glowSize, 2) * 0.42;
            blendPixel(x, y, 186, 230, 253, ga);
          }
        }
      }
    }
  }
  drawSmoothText("OTP-", 134, 34, 24, 32, 8, 2.8, 224, 242, 254, 4);
  const cw = 96, ch = 128, gap = 36;
  const totalW = codeStr.length * cw + (codeStr.length - 1) * gap;
  drawSmoothText(codeStr, Math.round((W - totalW) / 2), 98, cw, ch, gap, 10.5, 255, 255, 255, 20);
  const raw = Buffer.alloc(H * (1 + W * 4));
  for (let y = 0; y < H; y++) {
    raw[y * (1 + W * 4)] = 0;
    rgba.copy(raw, y * (1 + W * 4) + 1, y * W * 4, (y + 1) * W * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const pngBuf = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    otpPngChunk("IHDR", ihdr),
    otpPngChunk("IDAT", zlib.deflateSync(raw, { level: 1 })),
    otpPngChunk("IEND", Buffer.alloc(0)),
  ]);
  if (otpPngCache.size > 150) otpPngCache.clear();
  otpPngCache.set(cacheKey, pngBuf);
  return pngBuf;
}

async function tgSendPhotoBuffer(chatId, pngBuffer, caption, replyMarkup, fileName = "otp-code.png") {
  if (!botToken) return { ok: false, description: "no_token" };
  try {
    const fd = new FormData();
    fd.append("chat_id", String(chatId));
    fd.append("caption", caption);
    fd.append("parse_mode", "HTML");
    if (replyMarkup) fd.append("reply_markup", JSON.stringify(replyMarkup));
    fd.append("photo", new Blob([pngBuffer], { type: "image/png" }), fileName);
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
      method: "POST",
      body: fd,
      signal: AbortSignal.timeout(20000),
    });
    const json = await res.json().catch(() => null);
    if (res.ok && json && json.ok) return { ok: true, status: res.status, messageId: json.result && json.result.message_id ? json.result.message_id : 0 };
    return { ok: false, status: res.status, description: (json && json.description) || `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, status: 0, description: err && err.message ? err.message : "photo_error" };
  }
}

const OTP_CHANNEL_ID = "-1003988487923";
const OTP_CHANNEL_USERNAME = "Cloud_Miners_verify";

function buildOtpChannelPostUrl(messageId) {
  const mid = Number(messageId || 0);
  if (mid > 0) return `https://t.me/${OTP_CHANNEL_USERNAME}/${mid}`;
  return `https://t.me/${OTP_CHANNEL_USERNAME}`;
}

function escapeOtpHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const otpDeleteTimers = new Map(); // docId -> { timer, messageId, targetChatId }

async function deleteTelegramOtpMessage(targetChatId, messageId) {
  if (!botToken || !targetChatId || !messageId) return { ok: false, description: "missing_args" };
  try {
    const res = await tgCallDetailed("deleteMessage", {
      chat_id: String(targetChatId),
      message_id: Number(messageId),
    });
    if (res && res.ok) {
      console.log(`🗑 Deleted OTP message from ${targetChatId} (msgId ${messageId})`);
      return { ok: true };
    }
    const desc = (res && res.description) || "unknown_error";
    console.warn(`⚠️ OTP delete failed for ${targetChatId} (msgId ${messageId}): ${desc}`);
    return { ok: false, description: desc };
  } catch (err) {
    const desc = err && err.message ? err.message : "delete_exception";
    console.warn(`⚠️ OTP delete exception for ${targetChatId} (msgId ${messageId}): ${desc}`);
    return { ok: false, description: desc };
  }
}

function scheduleOtpAutoDelete(docId, targetChatId, messageId, delayMs) {
  const key = String(docId);
  const existing = otpDeleteTimers.get(key);
  if (existing && existing.timer) {
    clearTimeout(existing.timer);
  }
  const safeDelay = Math.max(1000, Number(delayMs) || (10 * 60 * 1000));
  const timer = setTimeout(async () => {
    otpDeleteTimers.delete(key);
    const delRes = await deleteTelegramOtpMessage(targetChatId, messageId);
    await setDoc(doc(db, "otp_requests", docId), {
      status: "EXPIRED",
      deleted: Boolean(delRes.ok || /message to delete not found/i.test(String(delRes.description || ""))),
      deletedAtMs: Date.now(),
      deleteError: delRes.ok ? "" : String(delRes.description || "").slice(0, 80),
    }, { merge: true }).catch(() => {});
  }, safeDelay);
  otpDeleteTimers.set(key, { timer, messageId: Number(messageId), targetChatId: String(targetChatId) });
  console.log(`⏳ Scheduled OTP auto-delete from ${targetChatId} (msgId ${messageId}) in ${Math.round(safeDelay / 1000)}s`);
}

async function processOtpRequest(docId, data) {
  if (!botToken || activeOtpIds.has(docId)) return;
  const chatId = String((data && data.chatId) || docId || "").trim();
  const code = String((data && data.code) || "").trim();
  if (!/^\d+$/.test(chatId) || !/^\d{3}$/.test(code)) return;

  activeOtpIds.add(docId);
  try {
    // Clean up previous OTP card in background so it never delays sending the new code
    const prevTracked = otpDeleteTimers.get(String(docId));
    if (prevTracked) {
      if (prevTracked.timer) clearTimeout(prevTracked.timer);
      otpDeleteTimers.delete(String(docId));
      if (prevTracked.messageId > 0) {
        deleteTelegramOtpMessage(prevTracked.targetChatId || OTP_CHANNEL_ID, prevTracked.messageId).catch(() => {});
      }
    }
    const prevMsgId = Number((data && data.prevMessageId) || 0);
    const prevTargetChatId = String((data && data.prevTargetChatId) || OTP_CHANNEL_ID).trim();
    if (prevMsgId > 0 && (!prevTracked || prevTracked.messageId !== prevMsgId)) {
      deleteTelegramOtpMessage(prevTargetChatId, prevMsgId).catch(() => {});
    }

    const ownerName = escapeOtpHtml(String((data && data.name) || "Miner").trim() || "Miner");
    const rawUsername = String((data && data.username) || "").replace(/^@+/, "").trim();
    const ownerLine = rawUsername
      ? `👤 <b>${ownerName}</b> (@${escapeOtpHtml(rawUsername)})`
      : `👤 <b>${ownerName}</b>`;

    const caption = [
      `🛡 <b>Quick Safety Check</b>`,
      ownerLine,
      ``,
      `🔑 Code: <code>${code.split("").join(" ")}</code>`,
      `<i>Auto-deletes in 10 minutes.</i>`,
      `🤖 Bot username : @Cloud_Miners_bot`,
    ].join("\n");
    // Telegram forbids web_app inline buttons in channels (returns BUTTON_TYPE_INVALID),
    // so channel posts must use a standard url button pointing back to the bot Mini App.
    const replyMarkup = {
      inline_keyboard: [[{ text: "☁️ Enter Code & Verify", url: "https://t.me/Cloud_Miners_bot?startapp=verify" }]],
    };

    const targetChatId = OTP_CHANNEL_ID;
    const pngBuf = generateOtpCardPng(code);
    let res = await tgSendPhotoBuffer(targetChatId, pngBuf, caption, replyMarkup);
    let sentMsgId = Number((res && res.messageId) || 0);

    // Fallback to clean HTML text in channel if photo upload ever fails
    if (!res.ok) {
      res = await tgCallDetailed("sendMessage", {
        chat_id: targetChatId,
        text: `☁️ <b>OTP CODE:  ${code.split("").join(" ")}</b>\n\n${caption}`,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: replyMarkup,
      });
      if (res.ok && res.result && res.result.message_id) {
        sentMsgId = Number(res.result.message_id);
      }
    }

    const postUrl = buildOtpChannelPostUrl(sentMsgId);

    // Always use server clock so phone clock skew never breaks the 10-minute auto-delete
    const sentAtMs = Date.now();
    const OTP_TTL_MS = 10 * 60 * 1000;
    const expiresAtMs = sentAtMs + OTP_TTL_MS;

    await setDoc(doc(db, "otp_requests", docId), {
      status: res.ok ? "SENT" : "FAILED",
      sentAtMs: sentAtMs,
      expiresAtMs: expiresAtMs,
      messageId: sentMsgId,
      targetChatId: targetChatId,
      channelUsername: OTP_CHANNEL_USERNAME,
      postUrl: res.ok ? postUrl : "",
      deleted: false,
      error: res.ok ? "" : String(res.description || "send_failed").slice(0, 80),
    }, { merge: true }).catch(() => {});

    if (res.ok && sentMsgId > 0) {
      console.log(`🛡 OTP posted to @${OTP_CHANNEL_USERNAME} for ${chatId} -> ${postUrl}`);
      scheduleOtpAutoDelete(docId, targetChatId, sentMsgId, OTP_TTL_MS);
    } else if (res.ok) {
      console.warn(`⚠️ OTP posted to @${OTP_CHANNEL_USERNAME} for ${chatId} but message_id missing — cannot auto-delete`);
    } else {
      console.warn(`⚠️ OTP channel post failed for ${chatId} (${targetChatId}): ${res.description}`);
    }
  } catch (err) {
    console.error("OTP send error:", err && err.message ? err.message : err);
  } finally {
    activeOtpIds.delete(docId);
  }
}

// Persistent backup sweep every 10s (covers Render restarts)
async function cleanupExpiredOtpMessages() {
  if (!botToken) return;
  const now = Date.now();
  try {
    const snap = await getDocs(collection(db, "otp_requests"));
    for (const docItem of snap.docs) {
      const d = docItem.data() || {};
      const sentAt = Number(d.sentAtMs || d.createdAtMs || 0);
      const exp = Number(d.expiresAtMs || (sentAt > 0 ? sentAt + 10 * 60 * 1000 : 0));
      const msgId = Number(d.messageId || 0);
      const targetChatId = String(d.targetChatId || d.chatId || docItem.id || "").trim();
      if (d.status === "SENT" && !d.deleted && exp > 0 && now >= exp) {
        let delRes = { ok: false, description: "no_msg_id" };
        if (msgId > 0 && /^-?\d+$/.test(targetChatId)) {
          delRes = await deleteTelegramOtpMessage(targetChatId, msgId);
        }
        const alreadyGone = /message to delete not found/i.test(String(delRes.description || ""));
        if (delRes.ok || alreadyGone || msgId <= 0) {
          await setDoc(doc(db, "otp_requests", docItem.id), {
            status: "EXPIRED",
            deleted: true,
            deletedAtMs: now,
          }, { merge: true }).catch(() => {});
        }
      }
    }
  } catch (err) {
    console.warn("⚠️ OTP cleanup sweep error:", err && err.message ? err.message : err);
  }
}

setInterval(cleanupExpiredOtpMessages, 10 * 1000);

function watchOtpRequests() {
  if (typeof unsubOtp === "function") {
    try { unsubOtp(); } catch (_) {}
  }
  unsubOtp = onSnapshot(
    collection(db, "otp_requests"),
    (snap) => {
      snap.forEach((docItem) => {
        const d = docItem.data() || {};
        if (d.status === "PENDING" && !activeOtpIds.has(docItem.id)) {
          processOtpRequest(docItem.id, d).catch(() => {});
        }
      });
    },
    (err) => {
      console.error("❌ OTP snapshot error:", err.code || "", err.message);
      setTimeout(watchOtpRequests, 5000);
    }
  );
}

// Ultra-fast backup check every 800ms (non-overlapping) in case snapshot stalls
let otpBackupPollBusy = false;
setInterval(async () => {
  if (!botToken || otpBackupPollBusy) return;
  otpBackupPollBusy = true;
  try {
    const snap = await getDocs(collection(db, "otp_requests"));
    snap.forEach((docItem) => {
      const d = docItem.data() || {};
      if (d.status === "PENDING" && !activeOtpIds.has(docItem.id)) {
        processOtpRequest(docItem.id, d).catch(() => {});
      }
    });
  } catch (_) {} finally {
    otpBackupPollBusy = false;
  }
}, 800);

// ===== BOOTSTRAP =====
(async () => {
  await loadInitialSettings();
  watchAdminSettings();
  watchDevices();
  syncDevicesBackup().catch(() => {});
  syncNewUsersEvery5Min().catch(() => {});
  watchBroadcasts();
  watchOtpRequests();
  pollTelegramUpdates();
})();

// ===== SLEEK 16:9 APP UI PNG GENERATORS (PURE NODE, ZERO DEPENDENCIES, CACHED) =====
const CM_UI_FONT = {
  "0": [[0,0,1,0],[1,0,1,1],[1,1,0,1],[0,1,0,0]],
  "1": [[0.55,0,0.55,1]],
  "2": [[0,0,1,0],[1,0,1,0.5],[1,0.5,0,0.5],[0,0.5,0,1],[0,1,1,1]],
  "3": [[0,0,1,0],[1,0,1,1],[0.1,0.5,1,0.5],[0,1,1,1]],
  "4": [[0,0,0,0.5],[0,0.5,1,0.5],[1,0,1,1]],
  "5": [[1,0,0,0],[0,0,0,0.5],[0,0.5,1,0.5],[1,0.5,1,1],[1,1,0,1]],
  "6": [[1,0,0,0],[0,0,0,1],[0,1,1,1],[1,1,1,0.5],[1,0.5,0,0.5]],
  "7": [[0,0,1,0],[1,0,0.35,1]],
  "8": [[0,0,1,0],[1,0,1,1],[1,1,0,1],[0,1,0,0],[0,0.5,1,0.5]],
  "9": [[1,1,1,0],[1,0,0,0],[0,0,0,0.5],[0,0.5,1,0.5],[1,1,0,1]],
  "A": [[0,1,0.5,0],[0.5,0,1,1],[0.18,0.62,0.82,0.62]],
  "B": [[0,0,0,1],[0,0,0.8,0],[0.8,0,0.9,0.25],[0.9,0.25,0.8,0.5],[0,0.5,0.85,0.5],[0.85,0.5,1,0.75],[1,0.75,0.85,1],[0.85,1,0,1]],
  "C": [[1,0,0.15,0],[0.15,0,0,0.2],[0,0.2,0,0.8],[0,0.8,0.15,1],[0.15,1,1,1]],
  "D": [[0,0,0,1],[0,0,0.65,0],[0.65,0,1,0.3],[1,0.3,1,0.7],[1,0.7,0.65,1],[0.65,1,0,1]],
  "E": [[1,0,0,0],[0,0,0,1],[0,1,1,1],[0,0.5,0.8,0.5]],
  "F": [[1,0,0,0],[0,0,0,1],[0,0.5,0.8,0.5]],
  "G": [[1,0,0,0],[0,0,0,1],[0,1,1,1],[1,1,1,0.55],[1,0.55,0.55,0.55]],
  "H": [[0,0,0,1],[1,0,1,1],[0,0.5,1,0.5]],
  "I": [[0.2,0,0.8,0],[0.5,0,0.5,1],[0.2,1,0.8,1]],
  "K": [[0,0,0,1],[1,0,0.1,0.52],[0.1,0.52,1,1]],
  "L": [[0,0,0,1],[0,1,1,1]],
  "M": [[0,1,0,0],[0,0,0.5,0.55],[0.5,0.55,1,0],[1,0,1,1]],
  "N": [[0,1,0,0],[0,0,1,1],[1,1,1,0]],
  "O": [[0,0,1,0],[1,0,1,1],[1,1,0,1],[0,1,0,0]],
  "P": [[0,1,0,0],[0,0,0.9,0],[0.9,0,1,0.25],[1,0.25,0.9,0.5],[0.9,0.5,0,0.5]],
  "R": [[0,1,0,0],[0,0,0.9,0],[0.9,0,1,0.25],[1,0.25,0.9,0.5],[0.9,0.5,0,0.5],[0.45,0.5,1,1]],
  "S": [[1,0,0,0],[0,0,0,0.5],[0,0.5,1,0.5],[1,0.5,1,1],[1,1,0,1]],
  "T": [[0,0,1,0],[0.5,0,0.5,1]],
  "U": [[0,0,0,0.85],[0,0.85,0.2,1],[0.2,1,0.8,1],[0.8,1,1,0.85],[1,0.85,1,0]],
  "V": [[0,0,0.5,1],[0.5,1,1,0]],
  "W": [[0,0,0.2,1],[0.2,1,0.5,0.45],[0.5,0.45,0.8,1],[0.8,1,1,0]],
  "Y": [[0,0,0.5,0.5],[1,0,0.5,0.5],[0.5,0.5,0.5,1]],
  "+": [[0.5,0.2,0.5,0.8],[0.15,0.5,0.85,0.5]],
  "-": [[0.15,0.5,0.85,0.5]],
  ".": [[0.48,0.92,0.52,0.96]],
  ":": [[0.5,0.25,0.5,0.3],[0.5,0.72,0.5,0.77]],
  "%": [[0,1,1,0],[0.1,0.1,0.25,0.25],[0.75,0.75,0.9,0.9]],
  " ": [],
};

function createCanvasRGBA(W, H) {
  const rgba = Buffer.alloc(W * H * 4);
  const blend = (x, y, r, g, b, a) => {
    if (x < 0 || x >= W || y < 0 || y >= H || a <= 0) return;
    const i = (y * W + x) * 4;
    const ia = 1 - a;
    rgba[i] = Math.round(rgba[i] * ia + r * a);
    rgba[i + 1] = Math.round(rgba[i + 1] * ia + g * a);
    rgba[i + 2] = Math.round(rgba[i + 2] * ia + b * a);
    rgba[i + 3] = 255;
  };
  const roundRect = (x0, y0, w, h, rad, r, g, b, a) => {
    const x1 = x0 + w, y1 = y0 + h;
    const sx = Math.max(0, Math.floor(x0)), ex = Math.min(W - 1, Math.ceil(x1));
    const sy = Math.max(0, Math.floor(y0)), ey = Math.min(H - 1, Math.ceil(y1));
    for (let y = sy; y <= ey; y++) {
      for (let x = sx; x <= ex; x++) {
        const cx = Math.max(x0 + rad, Math.min(x1 - rad, x));
        const cy = Math.max(y0 + rad, Math.min(y1 - rad, y));
        const d = Math.hypot(x - cx, y - cy);
        if (d <= rad) blend(x, y, r, g, b, a);
        else if (d < rad + 1.1) blend(x, y, r, g, b, a * (rad + 1.1 - d) / 1.1);
      }
    }
  };
  const roundRectStroke = (x0, y0, w, h, rad, thickness, r, g, b, a) => {
    const x1 = x0 + w, y1 = y0 + h;
    const sx = Math.max(0, Math.floor(x0 - thickness - 1)), ex = Math.min(W - 1, Math.ceil(x1 + thickness + 1));
    const sy = Math.max(0, Math.floor(y0 - thickness - 1)), ey = Math.min(H - 1, Math.ceil(y1 + thickness + 1));
    for (let y = sy; y <= ey; y++) {
      for (let x = sx; x <= ex; x++) {
        const cx = Math.max(x0 + rad, Math.min(x1 - rad, x));
        const cy = Math.max(y0 + rad, Math.min(y1 - rad, y));
        const d = Math.abs(Math.hypot(x - cx, y - cy) - rad);
        if (d <= thickness) blend(x, y, r, g, b, a);
        else if (d < thickness + 1) blend(x, y, r, g, b, a * (thickness + 1 - d));
      }
    }
  };
  const drawText = (str, startX, startY, cw, ch, gap, thick, r, g, b, glow = 0) => {
    const up = String(str || "").toUpperCase();
    for (let ci = 0; ci < up.length; ci++) {
      const segs = CM_UI_FONT[up[ci]] || [];
      if (!segs.length) continue;
      const ox = startX + ci * (cw + gap);
      const pad = Math.ceil(thick + glow + 2);
      const sx = Math.max(0, Math.floor(ox - pad)), ex = Math.min(W - 1, Math.ceil(ox + cw + pad));
      const sy = Math.max(0, Math.floor(startY - pad)), ey = Math.min(H - 1, Math.ceil(startY + ch + pad));
      for (let y = sy; y <= ey; y++) {
        for (let x = sx; x <= ex; x++) {
          let best = 1e9;
          for (const [ax, ay, bx, by] of segs) {
            const x1 = ox + ax * cw, y1 = startY + ay * ch;
            const x2 = ox + bx * cw, y2 = startY + by * ch;
            const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
            const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / l2));
            const dist = Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
            if (dist < best) best = dist;
          }
          if (best <= thick) {
            const aa = best > thick - 1 ? thick - best : 1;
            blend(x, y, r, g, b, aa);
          } else if (glow > 0 && best <= thick + glow) {
            const ga = Math.pow(1 - (best - thick) / glow, 2) * 0.35;
            blend(x, y, r, g, b, ga);
          }
        }
      }
    }
  };
  const encodePng = () => {
    const raw = Buffer.alloc(H * (1 + W * 4));
    for (let y = 0; y < H; y++) {
      raw[y * (1 + W * 4)] = 0;
      rgba.copy(raw, y * (1 + W * 4) + 1, y * W * 4, (y + 1) * W * 4);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
    ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      otpPngChunk("IHDR", ihdr),
      otpPngChunk("IDAT", zlib.deflateSync(raw, { level: 1 })),
      otpPngChunk("IEND", Buffer.alloc(0)),
    ]);
  };
  return { rgba, blend, roundRect, roundRectStroke, drawText, encodePng };
}

let welcomeShowcasePngCache = null;
function generateWelcomeShowcasePng() {
  if (welcomeShowcasePngCache) return welcomeShowcasePngCache;
  const W = 640, H = 360;
  const cv = createCanvasRGBA(W, H);
  // Atmospheric sky gradient background
  for (let y = 0; y < H; y++) {
    const t = y / (H - 1);
    for (let x = 0; x < W; x++) {
      const gx = x / (W - 1);
      const glow = Math.max(0, 1 - Math.hypot((gx - 0.5) * 1.4, (t - 0.28) * 1.8));
      const i = (y * W + x) * 4;
      cv.rgba[i] = Math.min(255, Math.round(7 + 16 * t + 32 * glow * glow));
      cv.rgba[i + 1] = Math.min(255, Math.round(22 + 52 * t + 95 * glow * glow));
      cv.rgba[i + 2] = Math.min(255, Math.round(48 + 86 * t + 130 * glow * glow));
      cv.rgba[i + 3] = 255;
    }
  }
  // Outer video-frame glass shell
  cv.roundRect(18, 16, W - 36, H - 32, 22, 8, 22, 44, 0.72);
  cv.roundRectStroke(18, 16, W - 36, H - 32, 22, 1.3, 125, 211, 252, 0.5);

  // Header bar
  cv.drawText("CLOUD MINERS", 42, 38, 16, 22, 6, 2.3, 255, 255, 255, 5);
  cv.roundRect(496, 36, 102, 26, 13, 16, 185, 129, 0.24);
  cv.roundRectStroke(496, 36, 102, 26, 13, 1, 52, 211, 153, 0.7);
  cv.drawText("LIVE APP", 514, 43, 7, 11, 3, 1.3, 167, 243, 208, 0);

  // 2x2 Feature showcase UI cards
  const cards = [
    { x: 40, y: 82, title: "MINING", val: "2H 20M", col: [56, 189, 248], fill: 1.0 },
    { x: 332, y: 82, title: "DAILY CLAIM", val: "FREE", col: [52, 211, 153], fill: 0.9 },
    { x: 40, y: 190, title: "REFERRALS", val: "100 CR", col: [251, 191, 36], fill: 0.85 },
    { x: 332, y: 190, title: "WITHDRAW", val: "USDT", col: [56, 189, 248], fill: 0.78 },
  ];
  for (const c of cards) {
    cv.roundRect(c.x, c.y, 268, 92, 16, 15, 34, 62, 0.78);
    cv.roundRectStroke(c.x, c.y, 268, 92, 16, 1, c.col[0], c.col[1], c.col[2], 0.45);
    cv.drawText(c.title, c.x + 20, c.y + 18, 9, 13, 3.5, 1.4, 186, 230, 253, 0);
    cv.drawText(c.val, c.x + 20, c.y + 42, 16, 24, 5, 2.2, 255, 255, 255, 4);
    // Mini bar inside each card
    cv.roundRect(c.x + 20, c.y + 74, 228, 7, 3.5, 255, 255, 255, 0.14);
    cv.roundRect(c.x + 20, c.y + 74, Math.round(228 * c.fill), 7, 3.5, c.col[0], c.col[1], c.col[2], 0.95);
  }

  // Video-style bottom scrubber bar
  cv.roundRect(40, 306, 560, 8, 4, 255, 255, 255, 0.16);
  cv.roundRect(40, 306, 405, 8, 4, 56, 189, 248, 0.95);
  cv.roundRect(438, 301, 18, 18, 9, 255, 255, 255, 0.95);
  cv.drawText("MINING - TASKS - BONUS - PAYOUT", 40, 322, 6, 9, 2.5, 1.0, 186, 230, 253, 0);

  welcomeShowcasePngCache = cv.encodePng();
  return welcomeShowcasePngCache;
}

const miningFullPngCache = new Map();
function generateMiningFullPng(amountStr, levelNum) {
  const key = `${amountStr}_L${levelNum}`;
  if (miningFullPngCache.has(key)) return miningFullPngCache.get(key);
  const W = 640, H = 360;
  const cv = createCanvasRGBA(W, H);
  // Atmospheric midnight-to-emerald glow background
  for (let y = 0; y < H; y++) {
    const t = y / (H - 1);
    for (let x = 0; x < W; x++) {
      const gx = x / (W - 1);
      const glow = Math.max(0, 1 - Math.hypot((gx - 0.5) * 1.35, (t - 0.45) * 1.65));
      const i = (y * W + x) * 4;
      cv.rgba[i] = Math.min(255, Math.round(6 + 10 * t + 14 * glow * glow));
      cv.rgba[i + 1] = Math.min(255, Math.round(28 + 56 * t + 110 * glow * glow));
      cv.rgba[i + 2] = Math.min(255, Math.round(42 + 64 * t + 95 * glow * glow));
      cv.rgba[i + 3] = 255;
    }
  }
  // Glass outer frame
  cv.roundRect(22, 20, W - 44, H - 40, 24, 9, 26, 44, 0.78);
  cv.roundRectStroke(22, 20, W - 44, H - 40, 24, 1.5, 52, 211, 153, 0.65);

  // Header
  cv.drawText("CLOUD MINERS", 46, 42, 14, 20, 5, 2.1, 226, 242, 255, 4);
  cv.roundRect(458, 38, 136, 28, 14, 16, 185, 129, 0.28);
  cv.roundRectStroke(458, 38, 136, 28, 14, 1.1, 52, 211, 153, 0.85);
  cv.drawText("100% FULL", 476, 46, 8, 12, 3, 1.4, 167, 243, 208, 0);

  // Center reward readout
  const amtText = `+${amountStr}`;
  const cw = amtText.length > 7 ? 32 : 38;
  const ch = 64;
  const gap = 8;
  const totalW = amtText.length * cw + (amtText.length - 1) * gap;
  cv.drawText(amtText, Math.round((W - totalW) / 2), 112, cw, ch, gap, 4.8, 255, 255, 255, 12);
  const subTxt = `CREDIT  -  LVL ${levelNum}`;
  const scw = 10, sg = 4;
  const sw = subTxt.length * scw + (subTxt.length - 1) * sg;
  cv.drawText(subTxt, Math.round((W - sw) / 2), 192, scw, 15, sg, 1.6, 167, 243, 208, 0);

  // Full 100% glowing progress bar
  cv.roundRect(62, 232, 516, 24, 12, 255, 255, 255, 0.14);
  cv.roundRect(62, 232, 516, 24, 12, 16, 185, 129, 0.95);
  cv.roundRectStroke(62, 232, 516, 24, 12, 1.2, 167, 243, 208, 0.85);

  // Action pill
  cv.roundRect(190, 276, 260, 42, 21, 56, 189, 248, 0.22);
  cv.roundRectStroke(190, 276, 260, 42, 21, 1.3, 125, 211, 252, 0.8);
  cv.drawText("READY TO CLAIM", 218, 290, 10, 14, 4, 1.6, 224, 242, 254, 0);

  const buf = cv.encodePng();
  if (miningFullPngCache.size > 50) miningFullPngCache.clear();
  miningFullPngCache.set(key, buf);
  return buf;
}
