const express = require("express");
const { initializeApp } = require("firebase/app");
const {
  getFirestore,
  doc,
  getDoc,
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

// ===== 3) REALTIME DEVICES CACHE + 2-SECOND MINING CLAIM REMINDER =====
function watchDevices() {
  const devicesCol = collection(db, "devices");
  onSnapshot(
    devicesCol,
    (snap) => {
      snap.docChanges().forEach((change) => {
        if (change.type === "removed") devicesCache.delete(change.doc.id);
        else devicesCache.set(change.doc.id, change.doc.data() || {});
      });
    },
    (err) => {
      console.error("❌ Devices snapshot error:", err.code || "", err.message);
    }
  );
}

async function checkMiningReminders() {
  if (!botToken) return;
  const now = Date.now();
  for (const [deviceId, devData] of devicesCache.entries()) {
    const st = devData && devData.state;
    if (!st) continue;
    const sessionState = String(st.sessionState || "");
    const sessionEnd = Number(st.sessionEnd || 0);
    const alreadySentForEnd = Number(devData.claimReminderSentForEnd || 0);
    if (
      (sessionState === "RUNNING" || sessionState === "CLAIMABLE") &&
      sessionEnd > 0 &&
      now >= sessionEnd &&
      alreadySentForEnd !== sessionEnd &&
      !sendingReminderFor.has(`${deviceId}_${sessionEnd}`)
    ) {
      const targetChatId = String(devData.primaryChatId || st.primaryChatId || "").trim();
      if (!targetChatId || !/^\d+$/.test(targetChatId)) continue;
      const lockKey = `${deviceId}_${sessionEnd}`;
      sendingReminderFor.add(lockKey);
      try {
        const reminderText = [
          `🔔 <b>CLOUD MINERS — Reminder!</b>`,
          ``,
          `☁️ Your mining cycle is complete!`,
          `Claim your <b>Cloud CREDIT</b> and start again to keep earning.`,
        ].join("\n");
        const sent = await tgCall("sendMessage", {
          chat_id: targetChatId,
          text: reminderText,
          parse_mode: "HTML",
          disable_web_page_preview: true,
          reply_markup: {
            inline_keyboard: [[buildMiniAppButton("Claim Cloud CREDIT Now", "mining")]],
          },
        });
        if (sent && sent.ok) {
          await setDoc(doc(db, "devices", deviceId), { claimReminderSentForEnd: sessionEnd }, { merge: true });
          devData.claimReminderSentForEnd = sessionEnd;
          console.log(`🔔 Claim reminder sent to ${targetChatId} (device ${deviceId})`);
        }
      } catch (err) {
        console.error("Reminder send error:", err.message);
      } finally {
        sendingReminderFor.delete(lockKey);
      }
    }
  }
}

setInterval(checkMiningReminders, 2000);

// ===== BOOTSTRAP =====
(async () => {
  await loadInitialSettings();
  watchAdminSettings();
  watchDevices();
  pollTelegramUpdates();
})();
