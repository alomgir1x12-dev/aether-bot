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
function applySettingsData(data, source) {
  if (!data || typeof data !== "object") return;
  if (data.botToken) applyToken(data.botToken, source);
  if (data.webAppUrl && String(data.webAppUrl).trim().startsWith("https://") && !String(data.webAppUrl).includes("t.me/")) {
    webAppBaseUrl = normalizeWebAppUrl(data.webAppUrl);
  }
  if (data.payChannelUrl && String(data.payChannelUrl).trim()) {
    payChannelUrl = String(data.payChannelUrl).trim();
  }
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
    await tgCall("sendMessage", {
      chat_id: chatId,
      text: welcomeText,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [
          [buildMiniAppButton("☁ Start Cloud Mining", startParam)],
          [{ text: "🌐 Community / Pay Channel", url: payChannelUrl }],
        ],
      },
    });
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
    const reminderText = [
      `🔔 <b>CLOUD MINERS — Reminder!</b>`,
      ``,
      `☁️ Your mining cycle is complete!`,
      `Claim your <b>Cloud CREDIT</b> and start again to keep earning.`,
    ].join("\n");
    const sent = await tgCallDetailed("sendMessage", {
      chat_id: targetChatId,
      text: reminderText,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [[buildMiniAppButton("Claim Cloud CREDIT Now", "mining")]],
      },
    });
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
    const BATCH_SIZE = 20; // Safe concurrent speed (~20-25 msg/sec, under Telegram 30/sec limit)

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

      // Update live delivery progress in Firestore after each batch
      await setDoc(jobRef, {
        status: "SENDING",
        totalUsers,
        sentCount,
        failedCount,
        sentUsers,
        failedUsers,
        updatedAtMs: Date.now(),
      }, { merge: true }).catch(() => {});

      // Gentle pause between batches for Telegram rate limit stability
      if (i + BATCH_SIZE < recipients.length) {
        await new Promise((r) => setTimeout(r, 850));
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

// ===== BOOTSTRAP =====
(async () => {
  await loadInitialSettings();
  watchAdminSettings();
  watchDevices();
  syncDevicesBackup().catch(() => {});
  watchBroadcasts();
  pollTelegramUpdates();
})();
