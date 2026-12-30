const express = require("express");
const { initializeApp } = require("firebase/app");
const { getFirestore, doc, getDoc, setDoc, collection, onSnapshot } = require("firebase/firestore");

// ===== FIREBASE CONFIG - Render Env থেকে আসবে =====
const firebaseConfig = {
  apiKey: process.env.FIREBASE_API_KEY,
  authDomain: process.env.FIREBASE_AUTH_DOMAIN,
  projectId: process.env.FIREBASE_PROJECT_ID,
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.FIREBASE_APP_ID,
  measurementId: process.env.FIREBASE_MEASUREMENT_ID,
};
const fbApp = initializeApp(firebaseConfig);
const db = getFirestore(fbApp);

// ===== EXPRESS WEB SERVER + 5 SECOND SELF-PING [FIXED] =====
const app = express();
app.get("/", (req, res) => {
  res.send("Cloud Miners Bot is Online ✅");
});
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Web Server Live on Port ${PORT}`);
});

// Proti 5 second por por nijeke ping dibe - FIXED
setInterval(() => {
  const host = process.env.RENDER_EXTERNAL_HOSTNAME;
  const url = process.env.RENDER_EXTERNAL_URL || (host ? `https://${host}` : null);
  if (url) {
    fetch(url)
      .then(() => console.log("Ping OK - Bot Jagroto ✅"))
      .catch(() => console.log("Ping Fail"));
  } else {
    console.log("Ping - Bot Running...");
  }
}, 5 * 1000);
// ===== PING SES =====

// ===== BOT STATE =====
let botToken = process.env.BOT_TOKEN || "";
let webAppBaseUrl = process.env.WEB_APP_URL || "";
let payChannelUrl = "https://t.me/Cloud_Miners_Pay";
let botUsername = "Cloud_Miners_bot";
let lastUpdateId = 0;
let isPolling = false;
let devicesCache = new Map();
let sendingReminderFor = new Set();

async function tgCall(method, payload) {
  if (!botToken) return null;
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (err) { return null; }
}

function buildMiniAppButton(text, startParam) {
  const cleanBase = String(webAppBaseUrl || "").trim();
  const isHostedHttps = cleanBase.startsWith("https://") && !cleanBase.includes("t.me/");
  if (isHostedHttps) {
    const sep = cleanBase.includes("?") ? "&" : "?";
    const targetUrl = startParam ? `${cleanBase}${sep}startapp=${encodeURIComponent(startParam)}` : cleanBase;
    return { text, web_app: { url: targetUrl } };
  }
  const fallbackUrl = startParam ? `https://t.me/${botUsername}?startapp=${encodeURIComponent(startParam)}` : `https://t.me/${botUsername}?startapp=mining`;
  return { text, url: fallbackUrl };
}

function watchAdminSettings() {
  const settingsRef = doc(db, "config", "settings");
  onSnapshot(settingsRef, (snap) => {
    if (!snap.exists()) return;
    const data = snap.data() || {};
    const nextToken = String(data.botToken || "").trim();
    if (nextToken && nextToken !== botToken) {
      botToken = nextToken;
      console.log("✅ Bot Token loaded/updated from Admin Firebase!");
    }
    if (data.webAppUrl && String(data.webAppUrl).trim()) webAppBaseUrl = String(data.webAppUrl).trim();
    if (data.payChannelUrl && String(data.payChannelUrl).trim()) payChannelUrl = String(data.payChannelUrl).trim();
  }, (err) => { console.error("Config snapshot error:", err.message); });
}

async function loadInitialSettings() {
  try {
    const snap = await getDoc(doc(db, "config", "settings"));
    if (snap.exists()) {
      const data = snap.data() || {};
      if (data.botToken) botToken = String(data.botToken).trim();
      if (data.webAppUrl) webAppBaseUrl = String(data.webAppUrl).trim();
      if (data.payChannelUrl) payChannelUrl = String(data.payChannelUrl).trim();
      console.log(botToken ? "✅ Initial Bot Token loaded." : "⚠️ No Bot Token in Admin yet.");
    }
  } catch (err) { console.error("Initial config load error:", err.message); }
}

async function handleIncomingUpdate(update) {
  const msg = update && update.message;
  if (!msg || !msg.text || !msg.chat || !msg.chat.id) return;
  const chatId = msg.chat.id;
  const text = String(msg.text).trim();
  if (text.startsWith("/start")) {
    const parts = text.split(/\s+/);
    const startParam = parts[1] ? parts[1].trim() : "mining";
    const firstName = (msg.from && msg.from.first_name) || "Miner";
    const welcomeText = `👋 <b>Welcome to CLOUD MINERS, ${firstName}!</b>\n\n` + `☁️ Mine Cloud CREDIT every <b>2h 20m</b> right inside Telegram.\n` + `⚡ Complete quick tasks &amp; ad missions to boost earnings.\n` + `⬆️ Upgrade your node level for higher global multiplier.\n` + `👥 Invite friends: <b>100 CREDIT</b> + <b>5% lifetime commission</b> from Day 1!\n\n` + `Tap below to launch the app and start mining.`;
    await tgCall("sendMessage", {
      chat_id: chatId, text: welcomeText, parse_mode: "HTML", disable_web_page_preview: true, protect_content: true,
      reply_markup: { inline_keyboard: [[buildMiniAppButton("🚀 START MINING", startParam)], [{ text: "🌐 Community / Pay Channel", url: payChannelUrl }]] },
    });
  }
}

async function pollTelegramUpdates() {
  if (isPolling) return;
  isPolling = true;
  while (true) {
    if (!botToken) { await new Promise((r) => setTimeout(r, 3000)); continue; }
    try {
      const res = await fetch(`https://api.telegram.org/bot${botToken}/getUpdates?offset=${lastUpdateId + 1}&timeout=25&allowed_updates=${encodeURIComponent(JSON.stringify(["message"]))}`);
      if (res.ok) {
        const data = await res.json();
        if (data && data.ok && Array.isArray(data.result)) {
          for (const upd of data.result) {
            if (upd.update_id > lastUpdateId) lastUpdateId = upd.update_id;
            await handleIncomingUpdate(upd);
          }
        }
      } else { await new Promise((r) => setTimeout(r, 3000)); }
    } catch (_) { await new Promise((r) => setTimeout(r, 3000)); }
  }
}

function watchDevices() {
  const devicesCol = collection(db, "devices");
  onSnapshot(devicesCol, (snap) => {
    snap.docChanges().forEach((change) => {
      if (change.type === "removed") devicesCache.delete(change.doc.id);
      else devicesCache.set(change.doc.id, change.doc.data() || {});
    });
  }, (err) => { console.error("Devices snapshot error:", err.message); });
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
    if ((sessionState === "RUNNING" || sessionState === "CLAIMABLE") && sessionEnd > 0 && now >= sessionEnd && alreadySentForEnd !== sessionEnd && !sendingReminderFor.has(`${deviceId}_${sessionEnd}`)) {
      const targetChatId = String(devData.primaryChatId || st.primaryChatId || "").trim();
      if (!targetChatId || !/^\d+$/.test(targetChatId)) continue;
      const lockKey = `${deviceId}_${sessionEnd}`;
      sendingReminderFor.add(lockKey);
      try {
        const reminderText = `🔔 CLOUD MINERS ☁ Reminder!\n\n` + `Your dive is complete! Claim your Cloud CREDIT and dive again to keep earning! ☁`;
        const sent = await tgCall("sendMessage", {
          chat_id: targetChatId, text: reminderText, disable_web_page_preview: true, protect_content: true,
          reply_markup: { inline_keyboard: [[buildMiniAppButton("Claim Cloud CREDIT Now", "mining")]] },
        });
        if (sent && sent.ok) {
          await setDoc(doc(db, "devices", deviceId), { claimReminderSentForEnd: sessionEnd }, { merge: true });
          devData.claimReminderSentForEnd = sessionEnd;
          console.log(`🔔 Claim reminder sent to ${targetChatId} (device ${deviceId})`);
        }
      } catch (err) { console.error("Reminder send error:", err.message); }
      finally { sendingReminderFor.delete(lockKey); }
    }
  }
}
setInterval(checkMiningReminders, 2000);

(async () => {
  await loadInitialSettings();
  watchAdminSettings();
  watchDevices();
  pollTelegramUpdates();
})();
