const MAX_DOMAINS = 50;
const FIRST_RULE_ID = 1000;
const FIREBASE_API_KEY = "AIzaSyAHpkWaFwwI-QJWd06Dzkt6kc2tJXSkdA0";
const FIREBASE_PROJECT_ID = "fidelazion";
const SESSION_KEY = "fgFirebaseSession";
function normalizeDomain(value) {
  let domain = String(value || "").trim().toLowerCase();
  domain = domain.replace(/^https?:\/\//, "").split(/[/?#]/, 1)[0];
  domain = domain.replace(/^www\./, "").replace(/\.$/, "");
  if (!domain || domain.length > 253 || !domain.includes(".")) return null;
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain)) return null;
  return domain;
}

async function applyRules() {
  const { domains = [], enabled = false, remotePolicy = null, offlineLock = false } = await chrome.storage.local.get(["domains", "enabled", "remotePolicy", "offlineLock"]);
  const oldRules = await chrome.declarativeNetRequest.getDynamicRules();
  const blacklist = [...new Set((remotePolicy?.blacklist || []).map(normalizeDomain).filter(Boolean))].slice(0, MAX_DOMAINS);
  let rules = [];
  if (offlineLock) {
    rules = [{
      id: FIRST_RULE_ID, priority: 100, action: { type: "redirect", redirect: { extensionPath: "/blocked.html" } },
      condition: { urlFilter: "|http", resourceTypes: ["main_frame", "sub_frame"] }
    }];
  } else {
    rules = blacklist.map((domain, index) => ({
      id: 3000 + index, priority: 10, action: { type: "redirect", redirect: { extensionPath: "/blocked.html" } },
      condition: { urlFilter: `||${domain}^`, resourceTypes: ["main_frame", "sub_frame"] }
    }));
    if (remotePolicy?.mode === "block_all") {
      rules.push({
        id: FIRST_RULE_ID, priority: 1, action: { type: "redirect", redirect: { extensionPath: "/blocked.html" } },
        condition: { urlFilter: "|http", resourceTypes: ["main_frame", "sub_frame"] }
      });
    } else if (remotePolicy?.mode === "whitelist") {
      const allowed = [...new Set((remotePolicy.whitelist || []).map(normalizeDomain).filter(Boolean))].slice(0, MAX_DOMAINS);
      rules.push({
        id: FIRST_RULE_ID, priority: 1, action: { type: "redirect", redirect: { extensionPath: "/blocked.html" } },
        condition: { urlFilter: "|http", resourceTypes: ["main_frame", "sub_frame"] }
      }, ...allowed.map((domain, index) => ({
        id: 2000 + index, priority: 2, action: { type: "allow" },
        condition: { urlFilter: `||${domain}^`, resourceTypes: ["main_frame", "sub_frame"] }
      })));
    } else if (!remotePolicy && enabled) {
      rules.push(...[...new Set(domains.map(normalizeDomain).filter(Boolean))].slice(0, MAX_DOMAINS).map((domain, index) => ({
        id: FIRST_RULE_ID + index, priority: 1, action: { type: "redirect", redirect: { extensionPath: "/blocked.html" } },
        condition: { urlFilter: `||${domain}^`, resourceTypes: ["main_frame", "sub_frame"] }
      })));
    }
  }
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: oldRules.map(rule => rule.id),
    addRules: rules
  });
  await enforceOpenTabs(offlineLock ? { mode: "block_all" } : remotePolicy, enabled, domains);
}

function isBlockedByPolicy(url, remotePolicy, enabled, domains) {
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const blacklist = (remotePolicy?.blacklist || []).map(normalizeDomain).filter(Boolean);
  if (blacklist.some(domain => hostname === domain || hostname.endsWith("." + domain))) return true;
  if (remotePolicy?.mode === "block_all") return true;
  if (remotePolicy?.mode === "whitelist") {
    const allowed = (remotePolicy.whitelist || []).map(normalizeDomain).filter(Boolean);
    return !allowed.some(domain => hostname === domain || hostname.endsWith("." + domain));
  }
  if (!remotePolicy && enabled) {
    const blocked = [...new Set((domains || []).map(normalizeDomain).filter(Boolean))];
    return blocked.some(domain => hostname === domain || hostname.endsWith("." + domain));
  }
  return false;
}

async function enforceOpenTabs(remotePolicy, enabled, domains) {
  // DNR blocks new navigations, but a tab that was already displaying a page
  // stays open. Re-check all current tabs whenever a policy is refreshed.
  const tabs = await chrome.tabs.query({});
  const blockedPage = chrome.runtime.getURL("blocked.html");
  await Promise.all(tabs.filter(tab =>
    tab.id != null &&
    tab.url &&
    !tab.url.startsWith(blockedPage) &&
    isBlockedByPolicy(tab.url, remotePolicy, enabled, domains)
  ).map(tab => chrome.tabs.update(tab.id, { url: blockedPage }).catch(error => {
    console.warn("Focus Guard could not redirect an already-open blocked tab:", error.message || error);
  })));
}

async function requestJson(url, options = {}) {
  let response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    if (error instanceof TypeError || navigator.onLine === false) {
      await chrome.storage.local.set({ offlineLock: true, syncStatus: "offline", syncError: "Sin conexión: bloqueo total activado." });
      await applyRules();
    }
    throw error;
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data?.error?.message || data?.error?.errors?.[0]?.message || `HTTP ${response.status}`;
    throw new Error(message);
  }
  return data;
}

async function getFirebaseSession() {
  const stored = (await chrome.storage.local.get(SESSION_KEY))[SESSION_KEY];
  if (stored?.idToken && stored?.refreshToken && stored.expiresAt > Date.now() + 60_000) return stored;

  if (stored?.refreshToken) {
    try {
      const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: stored.refreshToken });
      const refreshed = await requestJson(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body
      });
      const session = {
        uid: refreshed.user_id,
        idToken: refreshed.id_token,
        refreshToken: refreshed.refresh_token,
        expiresAt: Date.now() + Number(refreshed.expires_in || 3600) * 1000
      };
      await chrome.storage.local.set({ [SESSION_KEY]: session });
      return session;
    } catch (error) {
      // A revoked/invalid anonymous session is replaced with a fresh one below.
      console.warn("Firebase session refresh failed; creating a new anonymous session.", error.message);
    }
  }

  const created = await requestJson(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${FIREBASE_API_KEY}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ returnSecureToken: true })
  });
  const session = {
    uid: created.localId, idToken: created.idToken, refreshToken: created.refreshToken,
    expiresAt: Date.now() + Number(created.expiresIn || 3600) * 1000
  };
  await chrome.storage.local.set({ [SESSION_KEY]: session });
  return session;
}

async function listFirestoreDocuments(path) {
  const session = await getFirebaseSession();
  const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/${path}?pageSize=100`;
  const data = await requestJson(url, { headers: { "Authorization": `Bearer ${session.idToken}` } });
  return (data.documents || []).map(doc => {
    const id = doc.name.split("/").pop();
    return { id, name: doc.fields?.name?.stringValue || id };
  }).sort((a,b) => a.name.localeCompare(b.name, "es"));
}
async function syncDevice(overrides = {}) {
  const saved = await chrome.storage.local.get(["deviceName", "deviceRoom", "studentName", "deviceSchoolId", "deviceClassId"]);
  const session = await getFirebaseSession();
  const documentUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/devices/${session.uid}`;
  let existingFields = null;
  let deviceStatus = "Pendiente";
  try {
    const existing = await requestJson(documentUrl, { headers: { "Authorization": `Bearer ${session.idToken}` } });
    existingFields = existing.fields || {};
    deviceStatus = existingFields.status?.stringValue || "Pendiente";
  } catch (error) {
    if (!/NOT_FOUND|not found/i.test(String(error.message))) throw error;
  }
  const profileLocked = existingFields?.profileLocked?.booleanValue === true;
  const isUserSave = ["studentName","schoolId","classId","name","room"].some(k => Object.prototype.hasOwnProperty.call(overrides,k));
  if (profileLocked && isUserSave) throw new Error("Los datos están bloqueados por el centro. Solicita al administrador que los desbloquee desde el panel.");
  const schoolId = isUserSave ? String(overrides.schoolId || "") : (existingFields?.schoolId?.stringValue || saved.deviceSchoolId || "");
  const classId = isUserSave ? String(overrides.classId || "") : (existingFields?.classId?.stringValue || saved.deviceClassId || "");
  const studentName = isUserSave ? String(overrides.studentName || "") : (existingFields?.owner?.stringValue || saved.studentName || "");
  const room = isUserSave ? String(overrides.className || "") : (existingFields?.room?.stringValue || saved.deviceRoom || "");
  if (isUserSave && (!studentName.trim() || !schoolId || !classId || !room.trim())) throw new Error("Completa tu nombre, colegio y clase.");
  const name = existingFields?.name?.stringValue || saved.deviceName || `Chromebook-${session.uid.slice(0,6)}`;
  const lockAfterSave = isUserSave && Boolean(studentName.trim()) && Boolean(schoolId) && Boolean(classId);
  const nextProfileLocked = lockAfterSave ? true : profileLocked;
  await chrome.storage.local.set({
    deviceName: name, deviceRoom: room || "Sin asignar", studentName,
    deviceSchoolId: schoolId, deviceClassId: classId, profileLocked: nextProfileLocked
  });
  const now = new Date().toISOString();
  let currentUrl = "";
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (activeTab?.url && /^https?:\/\//i.test(activeTab.url)) currentUrl = activeTab.url.slice(0,2048);
  } catch (error) { console.warn("Focus Guard could not read the active tab URL:", error.message || error); }
  const fields = {
    name: { stringValue: name }, room: { stringValue: room || "Sin asignar" },
    owner: { stringValue: studentName || "Sin indicar" }, platform: { stringValue: "ChromeOS" },
    status: { stringValue: deviceStatus }, updatedAt: { timestampValue: now },
    lastSeen: { timestampValue: now }, currentUrl: { stringValue: currentUrl },
    updatedBy: { stringValue: session.uid }, profileLocked: { booleanValue: nextProfileLocked },
    ...(schoolId ? { schoolId: { stringValue: schoolId } } : {}),
    ...(classId ? { classId: { stringValue: classId } } : {})
  };
  const mask = Object.keys(fields).map(key => `updateMask.fieldPaths=${encodeURIComponent(key)}`).join("&");
  await requestJson(`${documentUrl}?${mask}`, {
    method:"PATCH", headers:{ "Authorization":`Bearer ${session.idToken}`, "Content-Type":"application/json" },
    body:JSON.stringify({fields})
  });
  return { uid:session.uid, name, room, owner:studentName, lastSeen:now, currentUrl, profileLocked:nextProfileLocked, schoolId, classId };
}


async function recordRecentUrl(value) {
  const urlValue = String(value || "").slice(0, 2048);
  if (!/^https?:\/\//i.test(urlValue)) return;
  const session = await getFirebaseSession();
  const documentUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/devices/${session.uid}`;
  const headers = { "Authorization": `Bearer ${session.idToken}` };
  const existing = await requestJson(documentUrl, { headers });
  const raw = existing.fields?.recentUrls?.arrayValue?.values || [];
  const history = raw.map(item => {
    const fields = item.mapValue?.fields || {};
    return {
      url: fields.url?.stringValue || "",
      visitedAt: fields.visitedAt?.timestampValue || ""
    };
  }).filter(item => /^https?:\/\//i.test(item.url));
  const now = new Date().toISOString();
  const next = history.slice();
  if (next[0]?.url === urlValue) next.shift();
  next.unshift({ url: urlValue, visitedAt: now });
  const values = next.slice(0, 30).map(item => ({
    mapValue: { fields: {
      url: { stringValue: item.url },
      visitedAt: { timestampValue: item.visitedAt }
    }}
  }));
  await requestJson(`${documentUrl}?updateMask.fieldPaths=recentUrls`, {
    method: "PATCH",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: { recentUrls: { arrayValue: { values } } } })
  });
}

let recentUrlWriteQueue = Promise.resolve();
chrome.webNavigation.onCommitted.addListener(details => {
  if (details.frameId !== 0 || !/^https?:\/\//i.test(details.url)) return;
  recentUrlWriteQueue = recentUrlWriteQueue
    .then(() => recordRecentUrl(details.url))
    .catch(error => console.warn("Focus Guard could not save URL history:", error.message || error));
});

async function syncRemotePolicy(deviceRoom = "", schoolId = "", clearOfflineLock = false) {
  const session = await getFirebaseSession();
  const headers = { "Authorization": `Bearer ${session.idToken}` };
  let selectedPolicy = null;
  let deviceClassId = "";
  let familyPolicy = null;
  try {
    const deviceUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/devices/${session.uid}`;
    const deviceDoc = await requestJson(deviceUrl, { headers });
    const fields = deviceDoc.fields || {};
    schoolId = fields.schoolId?.stringValue || schoolId;
    deviceClassId = fields.classId?.stringValue || "";
    const familyMode = fields.familyPolicyMode?.stringValue || "inherit";
    if (["block_all", "whitelist"].includes(familyMode)) {
      familyPolicy = { mode: familyMode, whitelist: (fields.familyPolicyWhitelist?.arrayValue?.values || []).map(item => item.stringValue).filter(Boolean).slice(0, MAX_DOMAINS) };
    }
    const mode = fields.policyMode?.stringValue || "inherit";
    if (["free", "block_all", "whitelist"].includes(mode)) {
      const whitelist = (fields.policyWhitelist?.arrayValue?.values || []).map(item => item.stringValue).filter(Boolean).slice(0, MAX_DOMAINS);
      selectedPolicy = { mode, whitelist, blacklist: [], source: "device", schoolId };
    }
  } catch (error) {
    if (!/NOT_FOUND|not found/i.test(String(error.message))) {
      console.warn("Focus Guard could not sync device-specific policy:", error.message);
      return false;
    }
  }
  if (schoolId && !selectedPolicy) {
    try {
      const schoolUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/schools/${encodeURIComponent(schoolId)}/settings/navigationPolicy`;
      const schoolDoc = await requestJson(schoolUrl, { headers });
      const f = schoolDoc.fields || {};
      const schoolMode = f.mode?.stringValue || "free";
      const schoolWhitelist = (f.whitelist?.arrayValue?.values || []).map(x => x.stringValue).filter(Boolean).slice(0, MAX_DOMAINS);
      const schoolBlacklist = (f.blacklist?.arrayValue?.values || []).map(x => x.stringValue).filter(Boolean).slice(0, MAX_DOMAINS);
      const groupValues = f.groups?.arrayValue?.values || [];
      const groups = groupValues.map(item => {
        const g = item.mapValue?.fields || {};
        return { classId: g.classId?.stringValue || "", name: g.name?.stringValue || "", mode: g.mode?.stringValue || "", whitelist: (g.whitelist?.arrayValue?.values || []).map(v => v.stringValue).filter(Boolean) };
      });
      const match = groups.find(g => (g.classId && g.classId === deviceClassId) || (!g.classId && g.name.trim().toLocaleLowerCase() === String(deviceRoom).trim().toLocaleLowerCase()));
      if (match && ["free", "block_all", "whitelist"].includes(match.mode)) selectedPolicy = { mode: match.mode, whitelist: match.whitelist.slice(0, MAX_DOMAINS), blacklist: schoolBlacklist, source: "group", schoolId };
      else if (["free", "block_all", "whitelist"].includes(schoolMode)) selectedPolicy = { mode: schoolMode, whitelist: schoolWhitelist, blacklist: schoolBlacklist, source: "school", schoolId };
    } catch (error) {
      if (!/NOT_FOUND|not found/i.test(String(error.message))) {
        console.warn("Focus Guard could not sync the school navigation policy:", error.message);
        return false;
      }
    }
  }
  if (!selectedPolicy) try {
    const groupsUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/settings/groupPolicies`;
    const groupDoc = await requestJson(groupsUrl, { headers });
    const groupValues = groupDoc.fields?.groups?.arrayValue?.values || [];
    const groups = groupValues.map(item => {
      const f = item.mapValue?.fields || {};
      return {
        name: f.name?.stringValue || "",
        mode: f.mode?.stringValue || "",
        whitelist: (f.whitelist?.arrayValue?.values || []).map(v => v.stringValue).filter(Boolean)
      };
    });
    const match = groups.find(g => g.name.trim().toLocaleLowerCase() === String(deviceRoom).trim().toLocaleLowerCase());
    if (match && ["free","block_all","whitelist"].includes(match.mode)) selectedPolicy = { mode: match.mode, whitelist: match.whitelist.slice(0, MAX_DOMAINS), source: "group", group: match.name };
  } catch (error) {
    if (!/NOT_FOUND|not found/i.test(String(error.message))) console.warn("Focus Guard could not sync group policies:", error.message);
  }
  if (!selectedPolicy) {
    const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/settings/globalPolicy`;
    try {
      const document = await requestJson(url, { headers });
      const fields = document.fields || {};
      const mode = fields.mode?.stringValue;
      if (["free", "block_all", "whitelist"].includes(mode)) {
        const whitelist = (fields.whitelist?.arrayValue?.values || []).map(item => item.stringValue).filter(Boolean).slice(0, MAX_DOMAINS);
        const blacklist = (fields.blacklist?.arrayValue?.values || []).map(item => item.stringValue).filter(Boolean).slice(0, MAX_DOMAINS);
        selectedPolicy = { mode, whitelist, blacklist, source: "global" };
      }
    } catch (error) {
      if (/NOT_FOUND|not found/i.test(String(error.message))) {
        if (familyPolicy) {
          selectedPolicy = { mode: "free", whitelist: [], blacklist: [], source: "default" };
        } else {
          if (clearOfflineLock) await chrome.storage.local.set({ offlineLock: false });
          await chrome.storage.local.remove("remotePolicy");
          await applyRules();
          return true;
        }
      }
      console.warn("Focus Guard could not sync the global navigation policy:", error.message);
      return false;
    }
  }
  if (selectedPolicy?.source === "device" && schoolId) {
    try {
      const schoolUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/schools/${encodeURIComponent(schoolId)}/settings/navigationPolicy`;
      const schoolDoc = await requestJson(schoolUrl, { headers });
      selectedPolicy.blacklist = (schoolDoc.fields?.blacklist?.arrayValue?.values || []).map(item => item.stringValue).filter(Boolean).slice(0, MAX_DOMAINS);
    } catch (error) {
      if (!/NOT_FOUND|not found/i.test(String(error.message))) return false;
      try {
        const legacyUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/settings/globalPolicy`;
        const legacyDoc = await requestJson(legacyUrl, { headers });
        selectedPolicy.blacklist = (legacyDoc.fields?.blacklist?.arrayValue?.values || []).map(item => item.stringValue).filter(Boolean).slice(0, MAX_DOMAINS);
      } catch (legacyError) {
        if (!/NOT_FOUND|not found/i.test(String(legacyError.message))) return false;
      }
    }
  }
  if (selectedPolicy?.source === "group" && !selectedPolicy.schoolId) {
    try {
      const globalUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/settings/globalPolicy`;
      const globalDoc = await requestJson(globalUrl, { headers });
      selectedPolicy.blacklist = (globalDoc.fields?.blacklist?.arrayValue?.values || []).map(item => item.stringValue).filter(Boolean).slice(0, MAX_DOMAINS);
    } catch (error) {
      if (!/NOT_FOUND|not found/i.test(String(error.message))) {
        console.warn("Focus Guard could not sync the global blacklist:", error.message);
        return false;
      }
    }
  }
  if (selectedPolicy && familyPolicy) {
    if (familyPolicy.mode === "block_all") {
      selectedPolicy.mode = "block_all";
      selectedPolicy.whitelist = [];
      selectedPolicy.source = "family-overlay";
    } else if (familyPolicy.mode === "whitelist" && selectedPolicy.mode !== "block_all") {
      const parentAllowed = [...new Set(familyPolicy.whitelist.map(normalizeDomain).filter(Boolean))];
      const schoolAllowed = selectedPolicy.mode === "whitelist" ? [...new Set((selectedPolicy.whitelist || []).map(normalizeDomain).filter(Boolean))] : null;
      selectedPolicy.mode = "whitelist";
      if (schoolAllowed) {
        const intersection = [];
        for (const familyDomain of parentAllowed) for (const schoolDomain of schoolAllowed) {
          if (familyDomain === schoolDomain) intersection.push(familyDomain);
          else if (familyDomain.endsWith("." + schoolDomain)) intersection.push(familyDomain);
          else if (schoolDomain.endsWith("." + familyDomain)) intersection.push(schoolDomain);
        }
        selectedPolicy.whitelist = [...new Set(intersection)].slice(0, MAX_DOMAINS);
      } else selectedPolicy.whitelist = parentAllowed.slice(0, MAX_DOMAINS);
      selectedPolicy.source = "family-overlay";
    }
  }
  if (selectedPolicy) {
    await chrome.storage.local.set({
      remotePolicy: selectedPolicy,
      ...(clearOfflineLock ? { offlineLock: false } : {})
    });
    await applyRules();
    return true;
  }
  return false;
}
async function reportSync() {
  if (navigator.onLine === false) {
    await chrome.storage.local.set({ offlineLock: true, syncStatus: "offline", syncError: "Sin conexión: bloqueo total activado." });
    await applyRules();
    return null;
  }
  let device = null;
  try { device = await syncDevice(); }
  catch (error) { console.error("Focus Guard Firebase device sync failed:", error); }
  let policySynced = false;
  try {
    const saved = await chrome.storage.local.get("deviceRoom");
    policySynced = await syncRemotePolicy(
      device?.room || saved.deviceRoom || "",
      device?.schoolId || "",
      true
    );
  } catch (error) { console.warn("Focus Guard could not refresh the navigation policy:", error.message || error); }
  if (device?.currentUrl) {
    recentUrlWriteQueue = recentUrlWriteQueue.then(() => recordRecentUrl(device.currentUrl))
      .catch(error => console.warn("Focus Guard could not save current URL history:", error.message || error));
  }
  if (policySynced) {
    await chrome.storage.local.set({
      offlineLock: false,
      syncStatus: device ? "ok" : "policy_ok",
      syncError: device ? "" : "Política actualizada; no se pudo actualizar el registro de actividad.",
      ...(device ? { lastSyncAt: device.lastSeen } : {})
    });
    await applyRules();
    return device;
  }
  await chrome.storage.local.set({ offlineLock: true, syncStatus: "offline", syncError: "No se pudo recuperar la política de Firebase: bloqueo total activado." });
  await applyRules();
  return null;
}
chrome.runtime.onInstalled.addListener(() => {
  applyRules().catch(console.error);
  chrome.alarms.create("fg-heartbeat", { periodInMinutes: 1 });
  reportSync().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  applyRules().catch(console.error);
  chrome.alarms.create("fg-heartbeat", { periodInMinutes: 1 });
  reportSync().catch(() => {});
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === "fg-heartbeat") reportSync().catch(() => {});
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.domains || changes.enabled || changes.remotePolicy)) applyRules().catch(console.error);
});
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "GET_ONBOARDING_SCHOOLS") {
    listFirestoreDocuments("schools").then(schools => sendResponse({ok:true,schools}))
      .catch(error => sendResponse({ok:false,error:String(error.message || error)}));
    return true;
  }
  if (message?.type === "GET_ONBOARDING_CLASSES") {
    if (!/^[A-Za-z0-9_-]{1,150}$/.test(String(message.schoolId || ""))) {
      sendResponse({ok:false,error:"Colegio no válido."}); return false;
    }
    listFirestoreDocuments(`schools/${encodeURIComponent(message.schoolId)}/classes`).then(classes => sendResponse({ok:true,classes}))
      .catch(error => sendResponse({ok:false,error:String(error.message || error)}));
    return true;
  }
  if (message?.type !== "SYNC_DEVICE") return;
  const overrides = {};
  for (const key of ["studentName", "schoolId", "classId", "className"]) {
    if (message[key] !== undefined) overrides[key] = message[key];
  }
  syncDevice(overrides).then(async device => {
    await chrome.storage.local.set({ syncStatus: "ok", syncError: "", lastSyncAt: device.lastSeen });
    sendResponse({ ok: true, device });
  }).catch(async error => {
    await chrome.storage.local.set({ syncStatus: "error", syncError: String(error.message || error).slice(0, 240) });
    sendResponse({ ok: false, error: String(error.message || error) });
  });
  return true;
});
