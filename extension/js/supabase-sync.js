// ─── SUPABASE SYNC MODULE ──────────────────────────────────────────────
// Handles all communication between extension and Supabase cloud database.
// Uses PostgREST API directly (no SDK needed).
// ────────────────────────────────────────────────────────────────────────

const SupabaseSync = (() => {
  const SUPABASE_URL = "https://sbuaojiamicreyysvnqj.supabase.co";
  const SUPABASE_ANON_KEY = "sb_publishable_OrTLSVqVljSOoIeUZIoIcw_O0udxgyq";
  const REST_URL = `${SUPABASE_URL}/rest/v1`;

  const EVENT_BUFFER_MAX = 50;
  const EVENT_FLUSH_INTERVAL_MS = 30000;
  const DEVICE_HEARTBEAT_MS = 2 * 60 * 1000;

  let operatorKey = null;
  let operatorId = null;
  let deviceId = null;
  let masterKey = null; // CryptoKey for encryption
  let eventBuffer = [];
  // Staff mode (#53): when the key handed in starts with STAFF_KEY_PREFIX we are
  // a hired staff member, not the owner. The only wire-level difference is which
  // header goes out — every existing call then scopes itself automatically,
  // because the database decides what a staff key may see.
  const STAFF_KEY_PREFIX = "SH-";
  let staffKey = null;

  let flushTimer = null;
  let heartbeatTimer = null;
  let initialized = false;

  // ─── HTTP HELPERS ─────────────────────────────────────────────────

  function headers() {
    const h = {
      "apikey": SUPABASE_ANON_KEY,
      "Authorization": `Bearer ${SUPABASE_ANON_KEY}`,
      "Content-Type": "application/json",
      "Prefer": "return=representation",
    };
    // Never send both. A staff member holding an operator key would match the
    // owner policies and see every client — that is the whole security hinge.
    if (staffKey) h["x-staff-key"] = staffKey;
    else if (operatorKey) h["x-operator-key"] = operatorKey;
    return h;
  }

  // #71 The VPN and Supabase both sit behind Cloudflare, so a rotation or a
  // burned exit drops cloud sync for a few seconds. Only flushEvents retried;
  // everything else lost its write silently — including the heartbeat, whose
  // absence makes other dashboards declare the device dead and hand the same
  // client to a second machine.
  //
  // Retries ONLY transport failures ("Failed to fetch"). An HTTP error (403,
  // 400, RLS rejection) is a real answer and must not be retried.
  const RETRY_ATTEMPTS = 3;
  const RETRY_BACKOFF_MS = [800, 2500];

  function isTransient(err) {
    const m = String((err && err.message) || err || "");
    return /failed to fetch|networkerror|network request failed|load failed|connection closed|net::err_|timed? ?out|aborted/i.test(m);
  }

  async function withRetry(fn, label) {
    let lastErr;
    for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
      try {
        return await fn();
      } catch (e) {
        lastErr = e;
        if (!isTransient(e) || attempt === RETRY_ATTEMPTS) break;
        const wait = RETRY_BACKOFF_MS[attempt - 1] || 2500;
        console.warn(`[SupabaseSync] ${label} network failure (try ${attempt}/${RETRY_ATTEMPTS}) — retrying in ${wait}ms`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
    throw lastErr;
  }

  async function query(table, params = "") {
    const res = await fetch(`${REST_URL}/${table}?${params}`, { headers: headers() });
    if (!res.ok) throw new Error(`GET ${table}: ${res.status} ${await res.text()}`);
    return res.json();
  }

  async function insert(table, data) {
    const res = await fetch(`${REST_URL}/${table}`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(data),
    });
    if (!res.ok) throw new Error(`INSERT ${table}: ${res.status} ${await res.text()}`);
    return res.json();
  }

  async function upsert(table, data, onConflict) {
    const h = { ...headers(), "Prefer": "return=representation,resolution=merge-duplicates" };
    const url = onConflict ? `${REST_URL}/${table}?on_conflict=${onConflict}` : `${REST_URL}/${table}`;
    const res = await fetch(url, {
      method: "POST",
      headers: h,
      body: JSON.stringify(data),
    });
    if (!res.ok) throw new Error(`UPSERT ${table}: ${res.status} ${await res.text()}`);
    return res.json();
  }

  async function update(table, match, data) {
    const params = Object.entries(match).map(([k, v]) => `${k}=eq.${v}`).join("&");
    const res = await fetch(`${REST_URL}/${table}?${params}`, {
      method: "PATCH",
      headers: headers(),
      body: JSON.stringify(data),
    });
    if (!res.ok) throw new Error(`UPDATE ${table}: ${res.status} ${await res.text()}`);
    return res.json();
  }

  async function remove(table, match) {
    const params = Object.entries(match).map(([k, v]) => `${k}=eq.${v}`).join("&");
    const res = await fetch(`${REST_URL}/${table}?${params}`, {
      method: "DELETE",
      headers: headers(),
    });
    if (!res.ok) throw new Error(`DELETE ${table}: ${res.status} ${await res.text()}`);
  }

  // ─── ENCRYPTION (AES-256-GCM) ────────────────────────────────────

  async function deriveKey(masterPassword, salt) {
    const enc = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey(
      "raw", enc.encode(masterPassword), "PBKDF2", false, ["deriveKey"]
    );
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: enc.encode(salt), iterations: 100000, hash: "SHA-256" },
      keyMaterial,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  async function encrypt(plaintext) {
    if (!masterKey) return plaintext;
    const enc = new TextEncoder();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      masterKey,
      enc.encode(plaintext)
    );
    const combined = new Uint8Array(iv.length + new Uint8Array(ciphertext).length);
    combined.set(iv);
    combined.set(new Uint8Array(ciphertext), iv.length);
    return btoa(String.fromCharCode(...combined));
  }

  async function decrypt(encoded) {
    if (!masterKey || !encoded) return encoded;
    try {
      const raw = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      const iv = raw.slice(0, 12);
      const ciphertext = raw.slice(12);
      const decrypted = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv },
        masterKey,
        ciphertext
      );
      return new TextDecoder().decode(decrypted);
    } catch {
      return encoded;
    }
  }

  // ─── INIT ─────────────────────────────────────────────────────────

  // A staff key cannot read the operators table, so the operator id is taken
  // off their own assigned client rows — that works under the staff read policy
  // with no extra database surface. staff_operator_id() covers the one case
  // that cannot: a staff member with nothing assigned yet.
  async function resolveStaffOperatorId() {
    try {
      const rows = await query("user_profiles", "select=operator_id&limit=1");
      if (rows && rows.length && rows[0].operator_id) return rows[0].operator_id;
    } catch (e) {
      console.warn("[SupabaseSync] staff operator lookup via profiles failed:", e.message);
    }
    try {
      const res = await fetch(`${REST_URL}/rpc/staff_operator_id`, {
        method: "POST",
        headers: headers(),
        body: "{}",
      });
      if (res.ok) {
        const val = await res.json();
        if (typeof val === "string" && val) return val;
      }
    } catch (e) {
      console.warn("[SupabaseSync] staff operator lookup via rpc failed:", e.message);
    }
    return null;
  }

  async function init(opKey, masterPassword, deviceName) {
    const isStaff = typeof opKey === "string" && opKey.startsWith(STAFF_KEY_PREFIX);

    if (isStaff) {
      staffKey = opKey;
      operatorKey = null;
      operatorId = await resolveStaffOperatorId();
      if (!operatorId) {
        throw new Error("Key not recognised, or no clients assigned to you yet. Ask the owner to assign at least one.");
      }
    } else {
      staffKey = null;
      operatorKey = opKey;
      const ops = await query("operators", "select=id");
      if (!ops || ops.length === 0) throw new Error("Invalid operator key");
      operatorId = ops[0].id;
    }

    // Derive encryption key
    if (masterPassword) {
      masterKey = await deriveKey(masterPassword, operatorId);
    }

    // Get or create device ID
    const stored = await chrome.storage.local.get(["__supabase_device_id"]);
    if (stored.__supabase_device_id) {
      deviceId = stored.__supabase_device_id;
      // Update last_seen
      try {
        await update("devices", { id: deviceId }, { last_seen: new Date().toISOString() });
      } catch {
        // Device might have been deleted, re-register
        deviceId = null;
      }
    }

    if (!deviceId) {
      const name = deviceName || `Device-${Date.now().toString(36)}`;
      const [device] = await insert("devices", {
        operator_id: operatorId,
        device_name: name,
        chrome_profile: "",
        last_seen: new Date().toISOString(),
      });
      deviceId = device.id;
      await chrome.storage.local.set({ __supabase_device_id: deviceId, __supabase_device_name: name });
    }

    // Save config locally (including master password for auto-reconnect decryption)
    await chrome.storage.local.set({
      __supabase_operator_key: opKey,
      __supabase_operator_id: operatorId,
      __supabase_master_pw: masterPassword || "",
      __supabase_is_staff: isStaff,
    });

    // Start event flush timer
    if (flushTimer) clearInterval(flushTimer);
    flushTimer = setInterval(() => flushEvents(), EVENT_FLUSH_INTERVAL_MS);

    // Start device heartbeat
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => heartbeat(), DEVICE_HEARTBEAT_MS);

    initialized = true;
    console.log("[SupabaseSync] Initialized — operator:", operatorId, "device:", deviceId);
    return { operatorId, deviceId };
  }

  async function initFromStorage() {
    const stored = await chrome.storage.local.get([
      "__supabase_operator_key",
      "__supabase_operator_id",
      "__supabase_device_id",
      "__supabase_master_pw",
      "__supabase_is_staff",
    ]);
    if (stored.__supabase_operator_key) {
      const key = stored.__supabase_operator_key;
      // Route the saved key to the right header. Sending a staff key as
      // x-operator-key matches no operator, so the dashboard would silently come
      // back empty on every reload.
      const isStaff = stored.__supabase_is_staff === true || key.startsWith(STAFF_KEY_PREFIX);
      staffKey    = isStaff ? key : null;
      operatorKey = isStaff ? null : key;
      operatorId = stored.__supabase_operator_id;
      deviceId = stored.__supabase_device_id;

      // Restore encryption key from saved master password
      if (stored.__supabase_master_pw && operatorId) {
        masterKey = await deriveKey(stored.__supabase_master_pw, operatorId);
      }

      if (flushTimer) clearInterval(flushTimer);
      flushTimer = setInterval(() => flushEvents(), EVENT_FLUSH_INTERVAL_MS);

      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => heartbeat(), DEVICE_HEARTBEAT_MS);

      initialized = true;
      console.log("[SupabaseSync] Restored from storage —", staffKey ? "STAFF mode" : "owner", "operator:", operatorId, "encryption:", !!masterKey);
      return true;
    }
    return false;
  }

  function isReady() { return initialized && operatorId && deviceId; }
  function hasEncryption() { return !!masterKey; }

  // ─── #100 WHAT THIS DEVICE IS ACTUALLY RUNNING ───────────────────
  //
  // `last_seen` only ever meant "this extension is loaded". The claim release
  // keyed on device silence, so a loaded-but-idle device kept stamping, never
  // looked stale, and sat on its claims forever — 51 of them on production.
  //
  // A device runs at most one client, under one of two keys:
  //
  //   activeAutomationUser  a booking run        (dashboard.js startUser)
  //   __abVerifyUser        a login health check (dashboard.js startLoginCheck)
  //
  // BOTH are needed. The login check deliberately does not set
  // activeAutomationUser — every booking path is gated on that key, so setting
  // it would let a check start hunting — but it does take a claim, because
  // updateUserStatus maps its "logging_in"/"on_dashboard" states to isActive.
  // Reading only activeAutomationUser would therefore release a client the
  // sweep is mid-login on, and another operator could start it at the same
  // time: two sessions on one portal account, which is what claims prevent.
  async function runningUsername() {
    const d = await chrome.storage.local.get(["activeAutomationUser", "__abVerifyUser"]);
    return d.activeAutomationUser || d.__abVerifyUser || "";
  }

  // Usernames seen claimed-but-not-running on the PREVIOUS tick. A claim is
  // released only when it appears here twice running — two heartbeats, so at
  // least two minutes of steady mismatch.
  //
  // This is what makes the release safe without having to prove every ordering
  // in the claim lifecycle. The windows do exist: stopSweep and the hung-check
  // path both clear __abVerifyUser before releasing the claim, leaving a claim
  // with no flag behind it. Every such window is sub-second, and a leak lasts
  // until someone notices. Two ticks separates them cleanly.
  let claimGrace = new Set();

  // Whether sql/09-device-running.sql has been run on this project. Until it
  // has, PostgREST rejects the whole PATCH with a 400 — which would stop
  // `last_seen` from being written at all, so every dashboard would see this
  // device as dead and release its clients. That is worse than the bug being
  // fixed, so the column is treated as optional: one failed write turns it off
  // for the session and the heartbeat carries on as it did before.
  let hasRunningColumn = true;

  function isMissingColumn(e) {
    const m = String((e && e.message) || "");
    return /running_username/i.test(m) && /(does not exist|could not find|schema cache|42703|PGRST204)/i.test(m);
  }

  async function releaseStrandedClaims(running) {
    const rows = await withRetry(() => query(
      "user_profiles",
      `select=username&operator_id=eq.${operatorId}&active_device_id=eq.${deviceId}`
    ), "releaseStrandedClaims");

    const mismatched = (rows || [])
      .map((r) => r.username)
      .filter((u) => u && u !== running);

    const due = mismatched.filter((u) => claimGrace.has(u));
    claimGrace = new Set(mismatched);
    if (!due.length) return;

    for (const u of due) {
      console.warn(`[SupabaseSync] #100 Releasing a stranded claim on "${u}" — ` +
        `this device holds it but is running ${running ? `"${running}"` : "nothing"}.`);
      await updateProfileStatus(u, "idle", false);
    }
  }

  async function heartbeat() {
    if (!isReady()) return;

    // null means "could not establish", which is NOT the same as "running
    // nothing". A failed storage read must never trigger a release.
    let running = null;
    try {
      running = await runningUsername();
    } catch (e) {
      console.warn("[SupabaseSync] Heartbeat could not read what this device is running " +
        "— skipping the claim release this tick:", e.message);
    }

    const stamp = async () => {
      const data = { last_seen: new Date().toISOString() };
      if (running !== null && hasRunningColumn) data.running_username = running || null;
      await withRetry(() => update("devices", { id: deviceId }, data), "heartbeat");
    };

    try {
      await stamp();
    } catch (e) {
      if (isMissingColumn(e)) {
        // Run sql/09-device-running.sql to turn this back on. Retry at once
        // without the column so this tick's last_seen is not lost.
        hasRunningColumn = false;
        console.warn("[SupabaseSync] #100 devices.running_username is missing — " +
          "run sql/09-device-running.sql. Stranded claims will not self-release until then.");
        try {
          await stamp();
        } catch (e2) {
          console.error("[SupabaseSync] Heartbeat failed after retries — other dashboards may release this client:", e2.message);
          return;
        }
      } else {
        // A missed heartbeat makes other dashboards treat this device as dead
        // and release the client — say so loudly, not as a passing warning.
        console.error("[SupabaseSync] Heartbeat failed after retries — other dashboards may release this client:", e.message);
        return;
      }
    }

    // Without the column the release has no published truth to stand on, and
    // the dashboard cannot show why a claim went. Leave claims alone.
    if (!hasRunningColumn) return;

    if (running === null) return;
    try {
      await releaseStrandedClaims(running);
    } catch (e) {
      // Nothing is lost by failing here; the next tick looks again.
      console.warn("[SupabaseSync] Stranded-claim release failed:", e.message);
    }
  }

  // ─── PROFILE SYNC ────────────────────────────────────────────────

  async function pushProfile(profile) {
    if (!isReady()) return null;

    // #53 — staff must never push a whole profile. encrypt() uses a fresh random
    // IV each time, so re-encrypting an UNCHANGED password still yields different
    // ciphertext; the column-limit trigger reads that as "staff edited the
    // credentials" and rejects the write. Guarding here (rather than in
    // auto-booking.js) keeps the live booking path untouched.
    if (staffKey) {
      console.log("[SupabaseSync] pushProfile skipped — staff mode");
      return null;
    }

    const data = {
      operator_id: operatorId,
      active_device_id: deviceId,
      username: profile.username,
      password_enc: await encrypt(profile.password),
      visa_type: profile.visaType || null,
      start_date: profile.startDate || null,
      end_date: profile.endDate || null,
      locations: profile.locations || [],
      applicant_count: profile.applicantCount || 1,
      price_per_person: profile.pricePerPerson ? parseInt(profile.pricePerPerson) : null,
      agreed_price: profile.agreedPrice ? parseInt(profile.agreedPrice) : null,
      auto_login: profile.autoLogin !== false,
      auto_dashboard: profile.autoDashboard !== false,
      auto_select: profile.autoSelect !== false,
      auto_submit: profile.autoSubmit !== false,
      captcha_mode: profile.captchaMode || "auto",
      status: profile.status || "idle",
      is_active: profile.isActive || false,
      // #90 Operator-set: "" normal, "booked", "not_required". Distinct from
      // `status`, which is the live automation state and changes by itself.
      service_state: profile.serviceState || null,
      // #94 Normalised by the dashboard before it gets here, so the booking
      // path never parses anything: an array of "YYYY-MM-DD", and whole days.
      excluded_dates: Array.isArray(profile.excludedDates) && profile.excludedDates.length
        ? profile.excludedDates : null,
      minimum_notice_days: Number(profile.minimumNoticeDays) > 0
        ? Math.floor(Number(profile.minimumNoticeDays)) : null,
      // #97 The appointment they already hold; anything on or after it is no
      // improvement. Null for a client booking for the first time.
      current_appointment_date: profile.currentAppointmentDate || null,
      // #98 Read from the portal home page during a login check, not typed.
      portal_ofc_date: profile.portalOfcDate || null,
      portal_consular_date: profile.portalConsularDate || null,
      portal_appointments_read_at: profile.portalAppointmentsReadAt || null,
    };

    // Security questions — local format is object { "question": "answer" }
    if (profile.securityQuestions) {
      const sq = profile.securityQuestions;
      const entries = Array.isArray(sq) ? sq.map(q => [q.question, q.answer]) : Object.entries(sq);
      for (let i = 0; i < Math.min(entries.length, 3); i++) {
        const [question, answer] = entries[i];
        data[`security_q${i + 1}`] = question || null;
        data[`security_a${i + 1}_enc`] = answer ? await encrypt(answer) : null;
      }
    }

    try {
      const result = await upsert("user_profiles", data, "operator_id,username");
      console.log("[SupabaseSync] Profile pushed:", profile.username);
      return result[0];
    } catch (e) {
      console.error("[SupabaseSync] pushProfile failed:", e.message);
      return null;
    }
  }

  async function pullProfiles() {
    if (!isReady()) return [];

    try {
      const profiles = await query("user_profiles", "select=*&order=username.asc");
      const decrypted = [];

      for (const p of profiles) {
        decrypted.push({
          id: p.id,
          username: p.username,
          password: await decrypt(p.password_enc),
          visaType: p.visa_type,
          startDate: p.start_date,
          endDate: p.end_date,
          locations: p.locations || [],
          applicantCount: p.applicant_count || 1,
          pricePerPerson: p.price_per_person,
          agreedPrice: p.agreed_price,
          autoLogin: p.auto_login,
          autoDashboard: p.auto_dashboard,
          autoSelect: p.auto_select,
          autoSubmit: p.auto_submit,
          captchaMode: p.captcha_mode,
          status: p.status,
          isActive: p.is_active,
          activeDeviceId: p.active_device_id,
          securityQuestions: [
            { question: p.security_q1, answer: await decrypt(p.security_a1_enc) },
            { question: p.security_q2, answer: await decrypt(p.security_a2_enc) },
            { question: p.security_q3, answer: await decrypt(p.security_a3_enc) },
          ].filter(q => q.question),
          updatedAt: p.updated_at,
          rateLimitedAt: p.rate_limited_at,
          assignedStaffId: p.assigned_staff_id || null,
          // #90 Empty on a project that has not run sql/05-service-state.sql,
          // which reads as "normal" — so an unmigrated project behaves exactly
          // as it did before.
          serviceState: p.service_state || "",
          // #94 Empty on a project that has not run sql/06-date-rules.sql,
          // which reads as "no rule" — so it behaves exactly as before.
          excludedDates: Array.isArray(p.excluded_dates) ? p.excluded_dates : [],
          minimumNoticeDays: Number(p.minimum_notice_days) > 0 ? Number(p.minimum_notice_days) : 0,
          currentAppointmentDate: p.current_appointment_date || "",
          portalOfcDate: p.portal_ofc_date || "",
          portalConsularDate: p.portal_consular_date || "",
          portalAppointmentsReadAt: p.portal_appointments_read_at || "",
          // #85 Last login-check result, from whichever machine ran it. Null on
          // a project that has not had sql/04-login-health.sql applied yet; the
          // dashboard reads that as "no cloud result" and keeps using whatever
          // this profile knows locally, so an unmigrated project still works.
          loginHealth: p.login_health_state
            ? {
                state: p.login_health_state,
                detail: p.login_health_detail || "",
                checkedAt: p.login_checked_at || null,
              }
            : null,
        });
      }

      console.log("[SupabaseSync] Pulled", decrypted.length, "profiles");
      return decrypted;
    } catch (e) {
      console.error("[SupabaseSync] pullProfiles failed:", e.message);
      return [];
    }
  }

  // The only profile write a staff member may make: date range and cities.
  // Sends ONLY those fields, so nothing else is rewritten and the column-limit
  // trigger has nothing to object to.
  async function updateProfileFields(username, fields) {
    if (!isReady()) throw new Error("Cloud sync not connected");
    const allowed = {};
    if (fields.startDate !== undefined) allowed.start_date = fields.startDate || null;
    if (fields.endDate !== undefined) allowed.end_date = fields.endDate || null;
    if (fields.locations !== undefined) allowed.locations = fields.locations || [];
    if (Object.keys(allowed).length === 0) return null;
    const rows = await update("user_profiles", { username: username }, allowed);
    return rows && rows[0];
  }

  async function deleteProfile(username) {
    if (!isReady()) return;
    try {
      await remove("user_profiles", { operator_id: operatorId, username });
      console.log("[SupabaseSync] Profile deleted:", username);
    } catch (e) {
      console.error("[SupabaseSync] deleteProfile failed:", e.message);
    }
  }

  async function updateProfileStatus(username, status, isActive = null) {
    if (!isReady()) return;
    const data = { status, updated_at: new Date().toISOString() };
    if (isActive !== null) {
      data.is_active = isActive;
      data.active_device_id = isActive ? deviceId : null;
      if (isActive) {
        const stored = await chrome.storage.local.get(["__supabase_device_name"]);
        data.active_device_name = stored.__supabase_device_name || null;
      } else {
        data.active_device_name = null;
      }
    }
    try {
      await withRetry(() => update("user_profiles", { operator_id: operatorId, username }, data), "updateProfileStatus");
    } catch (e) {
      console.error("[SupabaseSync] updateProfileStatus failed after retries:", e.message);
    }
  }

  // #85 Share a login-check result so every dashboard sees it, not only the
  // Chrome profile that ran the check. The caller has already written it to
  // chrome.storage.local, which is per-profile and per-machine; this is what
  // carries it to everyone else, the same way updateProfileStatus carries
  // `status`. A failure here is not worth surfacing — the local copy stands
  // and the next check will push again.
  async function updateLoginHealth(username, state, detail, checkedAt) {
    if (!isReady()) return;
    const data = {
      login_health_state: state || null,
      login_health_detail: (detail || "").slice(0, 500) || null,
      login_checked_at: checkedAt || new Date().toISOString(),
    };
    try {
      await withRetry(() => update("user_profiles", { operator_id: operatorId, username }, data), "updateLoginHealth");
    } catch (e) {
      console.error("[SupabaseSync] updateLoginHealth failed after retries:", e.message);
    }
  }

  // #90 Share an operator's Booked / No-longer-needed mark so every dashboard
  // agrees about who is still being worked. Written locally first by the
  // caller; this is what carries it to the other machines.
  async function updateServiceState(username, serviceState) {
    if (!isReady()) return;
    const data = {
      service_state: serviceState || null,
      updated_at: new Date().toISOString(),
    };
    try {
      await withRetry(() => update("user_profiles", { operator_id: operatorId, username }, data), "updateServiceState");
    } catch (e) {
      console.error("[SupabaseSync] updateServiceState failed after retries:", e.message);
    }
  }

  // ─── SLOT HISTORY ────────────────────────────────────────────────

  async function pushSlot(entry) {
    if (!isReady()) return;
    try {
      await withRetry(() => insert("slot_history", {
        operator_id: operatorId,
        device_id: deviceId,
        username: entry.username,
        location: entry.location,
        slot_date: entry.date,
        action: entry.action,
        in_range: entry.inRange || false,
        round: entry.round || null,
        detected_at: entry.detectedAt || new Date().toISOString(),
      }), "pushSlot");
    } catch (e) {
      console.error("[SupabaseSync] pushSlot failed after retries:", e.message);
    }
  }

  async function pushSlotBatch(entries) {
    if (!isReady() || entries.length === 0) return;
    const rows = entries.map(e => ({
      operator_id: operatorId,
      device_id: deviceId,
      username: e.username,
      location: e.location,
      slot_date: e.date,
      action: e.action,
      in_range: e.inRange || false,
      round: e.round || null,
      detected_at: e.detectedAt || new Date().toISOString(),
    }));
    try {
      await withRetry(() => insert("slot_history", rows), "pushSlotBatch");
    } catch (e) {
      console.error("[SupabaseSync] pushSlotBatch failed after retries:", e.message);
    }
  }

  async function pullSlotHistory(filters = {}) {
    if (!isReady()) return [];
    let params = "select=*&order=detected_at.desc&limit=500";
    if (filters.username) params += `&username=eq.${filters.username}`;
    if (filters.location) params += `&location=eq.${filters.location}`;
    if (filters.since) params += `&detected_at=gte.${filters.since}`;
    try {
      return await query("slot_history", params);
    } catch (e) {
      console.error("[SupabaseSync] pullSlotHistory failed:", e.message);
      return [];
    }
  }

  async function updateSlotAction(username, location, date, newAction) {
    if (!isReady()) return;
    try {
      const matches = await query("slot_history",
        `username=eq.${username}&location=eq.${encodeURIComponent(location)}&slot_date=eq.${date}&order=detected_at.desc&limit=1`
      );
      if (matches.length > 0) {
        await update("slot_history", { id: matches[0].id }, { action: newAction });
      }
    } catch (e) {
      console.error("[SupabaseSync] updateSlotAction failed:", e.message);
    }
  }

  // ─── EVENT LOGS (BUFFERED) ───────────────────────────────────────

  function bufferEvent(event) {
    if (!isReady()) return;
    eventBuffer.push({
      operator_id: operatorId,
      device_id: deviceId,
      username: event.username || null,
      event_type: event.type,
      message: event.message,
      metadata: event.metadata || null,
      created_at: event.timestamp || new Date().toISOString(),
    });
    if (eventBuffer.length >= EVENT_BUFFER_MAX) {
      flushEvents();
    }
  }

  async function flushEvents() {
    if (!isReady() || eventBuffer.length === 0) return;
    const batch = eventBuffer.splice(0);
    try {
      const h = { ...headers() };
      delete h["Prefer"]; // no return needed for batch insert
      const res = await fetch(`${REST_URL}/event_logs`, {
        method: "POST",
        headers: h,
        body: JSON.stringify(batch),
      });
      if (!res.ok) {
        console.warn("[SupabaseSync] flushEvents failed:", res.status);
        eventBuffer.unshift(...batch); // put back on failure
      } else {
        console.log("[SupabaseSync] Flushed", batch.length, "events");
      }
    } catch (e) {
      console.warn("[SupabaseSync] flushEvents error:", e.message);
      eventBuffer.unshift(...batch);
    }
  }

  async function pullEvents(filters = {}) {
    if (!isReady()) return [];
    let params = "select=*&order=created_at.desc&limit=200";
    if (filters.username) params += `&username=eq.${filters.username}`;
    if (filters.type) params += `&event_type=eq.${filters.type}`;
    if (filters.since) params += `&created_at=gte.${filters.since}`;
    try {
      return await query("event_logs", params);
    } catch (e) {
      console.error("[SupabaseSync] pullEvents failed:", e.message);
      return [];
    }
  }

  // ─── DAILY STATS ─────────────────────────────────────────────────

  async function pushDailyStat(stat) {
    if (!isReady()) return;
    try {
      await withRetry(() => upsert("daily_stats", {
        operator_id: operatorId,
        device_id: deviceId,
        username: stat.username || null,
        stat_date: stat.date,
        stat_hour: stat.hour != null ? stat.hour : null,
        location: stat.location || null,
        rounds: stat.rounds || 0,
        slots_found: stat.slotsFound || 0,
        slots_in_range: stat.slotsInRange || 0,
        missed: stat.missed || 0,
        booked: stat.booked || 0,
        errors: stat.errors || 0,
        captcha_attempts: stat.captchaAttempts || 0,
        captcha_success: stat.captchaSuccess || 0,
      }, "operator_id,device_id,username,stat_date,stat_hour,location"), "pushDailyStat");
    } catch (e) {
      console.error("[SupabaseSync] pushDailyStat failed after retries:", e.message);
    }
  }

  async function setRateLimitedAt(username, timestamp) {
    if (!isReady()) return;
    try {
      await withRetry(() => update("user_profiles", { operator_id: operatorId, username }, {
        rate_limited_at: timestamp,
        status: "rate_limited",
        is_active: false,
        active_device_id: null,
        active_device_name: null,
        updated_at: new Date().toISOString(),
      }), "setRateLimitedAt");
    } catch (e) {
      console.error("[SupabaseSync] setRateLimitedAt failed after retries:", e.message);
    }
  }

  async function clearRateLimitedAt(username) {
    if (!isReady()) return;
    try {
      await withRetry(() => update("user_profiles", { operator_id: operatorId, username }, {
        rate_limited_at: null,
        status: "idle",
        updated_at: new Date().toISOString(),
      }), "clearRateLimitedAt");
    } catch (e) {
      console.error("[SupabaseSync] clearRateLimitedAt failed after retries:", e.message);
    }
  }

  async function pushRequestStats(stats) {
    if (!isReady()) return;
    try {
      const stored = await chrome.storage.local.get(["__supabase_device_name"]);
      await withRetry(() => insert("request_stats", {
        device_name: stored.__supabase_device_name || null,
        username: stats.username || "",
        period_start: stats.periodStart,
        period_end: stats.periodEnd,
        total_requests: stats.totalRequests || 0,
        successful_requests: stats.successfulRequests || 0,
        blocked_requests: stats.blockedRequests || 0,
        avg_delay_sec: stats.avgDelaySec || 0,
        locations_checked: stats.locationsChecked || [],
        error_types: stats.errorTypes || {},
      }), "pushRequestStats");
    } catch (e) {
      console.error("[SupabaseSync] pushRequestStats failed after retries:", e.message);
    }
  }

  async function pullDailyStats(filters = {}) {
    if (!isReady()) return [];
    let params = "select=*&order=stat_date.desc,stat_hour.asc&limit=500";
    if (filters.username) params += `&username=eq.${filters.username}`;
    if (filters.days) {
      const since = new Date();
      since.setDate(since.getDate() - filters.days);
      params += `&stat_date=gte.${since.toISOString().split("T")[0]}`;
    }
    try {
      return await query("daily_stats", params);
    } catch (e) {
      console.error("[SupabaseSync] pullDailyStats failed:", e.message);
      return [];
    }
  }

  // ─── DEVICES ──────────────────────────────────────────────────────

  async function getDevices() {
    if (!isReady()) return [];
    try {
      return await query("devices", "select=*&order=last_seen.desc");
    } catch (e) {
      console.error("[SupabaseSync] getDevices failed:", e.message);
      return [];
    }
  }

  async function renameDevice(newName) {
    if (!isReady()) return;
    try {
      await update("devices", { id: deviceId }, { device_name: newName });
      await chrome.storage.local.set({ __supabase_device_name: newName });
    } catch (e) {
      console.error("[SupabaseSync] renameDevice failed:", e.message);
    }
  }

  async function deleteDevice() {
    if (!deviceId) throw new Error("No device registered");
    try {
      await remove("devices", { id: deviceId });
      // Clear all local Supabase state
      await chrome.storage.local.remove([
        "__supabase_device_id",
        "__supabase_device_name",
        "__supabase_operator_key",
        "__supabase_operator_id",
        "__supabase_master_pw",
        "__configLoaded",
      ]);
      // Stop timers
      if (flushTimer) clearInterval(flushTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      flushTimer = null;
      heartbeatTimer = null;
      // Reset state
      deviceId = null;
      operatorId = null;
      operatorKey = null;
      masterKey = null;
      initialized = false;
      console.log("[SupabaseSync] Device deleted and local state cleared");
    } catch (e) {
      console.error("[SupabaseSync] deleteDevice failed:", e.message);
      throw e;
    }
  }

  // ─── FULL SYNC (pull everything to local) ────────────────────────

  async function fullPull() {
    if (!isReady()) return null;
    try {
      const [profiles, slots, stats, devices] = await Promise.all([
        pullProfiles(),
        pullSlotHistory({ since: daysAgo(30) }),
        pullDailyStats({ days: 30 }),
        getDevices(),
      ]);
      console.log("[SupabaseSync] Full pull complete:", {
        profiles: profiles.length,
        slots: slots.length,
        stats: stats.length,
        devices: devices.length,
      });
      return { profiles, slots, stats, devices };
    } catch (e) {
      console.error("[SupabaseSync] fullPull failed:", e.message);
      return null;
    }
  }

  function daysAgo(n) {
    const d = new Date();
    d.setDate(d.getDate() - n);
    return d.toISOString();
  }

  // ─── STAFF / TEAM (issue #52) ─────────────────────────────────────
  // Owner-only. Every call below goes out with the operator key, so the
  // database's own rules are what actually enforce ownership — this layer
  // just talks to them.

  // Human-friendly but unguessable: 20 random chars from a 32-symbol alphabet
  // (~100 bits). Ambiguous characters (I, O, 0, 1) are left out so a key can be
  // read aloud or retyped without mistakes.
  function generateStaffKey() {
    const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const bytes = new Uint8Array(20);
    crypto.getRandomValues(bytes);
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
      if (i > 0 && i % 5 === 0) out += "-";
      out += ALPHABET[bytes[i] % ALPHABET.length];
    }
    return "SH-" + out;
  }

  async function listStaff() {
    if (!isReady()) return [];
    const rows = await query("staff", "select=*&order=name.asc");
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      staffKey: r.staff_key,
      role: r.role,
      active: r.active,
      createdAt: r.created_at,
    }));
  }

  async function createStaff(name, email) {
    if (!isReady()) throw new Error("Cloud sync not connected");
    const [row] = await insert("staff", {
      operator_id: operatorId,
      name: name,
      email: email || null,
      staff_key: generateStaffKey(),
      role: "staff",
      active: true,
    });
    return row;
  }

  async function updateStaff(id, fields) {
    if (!isReady()) throw new Error("Cloud sync not connected");
    const data = {};
    if (fields.name !== undefined) data.name = fields.name;
    if (fields.email !== undefined) data.email = fields.email || null;
    if (fields.active !== undefined) data.active = !!fields.active;
    const [row] = await update("staff", { id: id }, data);
    return row;
  }

  // Issues a brand new key. The old one stops working the moment this returns —
  // use it if a key was shared by mistake or a person left.
  async function regenerateStaffKey(id) {
    if (!isReady()) throw new Error("Cloud sync not connected");
    const [row] = await update("staff", { id: id }, { staff_key: generateStaffKey() });
    return row;
  }

  // Assign / unassign one client. staffId === null puts it back in the owner pool.
  async function assignClient(username, staffId) {
    if (!isReady()) throw new Error("Cloud sync not connected");
    await update("user_profiles", { operator_id: operatorId, username: username },
                 { assigned_staff_id: staffId || null });
  }

  // Bulk assign. PostgREST has no "IN" on the update helper, so this walks the
  // list; ~100 clients is small enough that a batch endpoint isn't worth it.
  // Returns { ok, failed } so a partial failure is visible rather than silent.
  async function assignClients(usernames, staffId) {
    let ok = 0;
    const failed = [];
    for (const u of usernames) {
      try {
        await assignClient(u, staffId);
        ok++;
      } catch (e) {
        failed.push({ username: u, error: e.message });
      }
    }
    return { ok, failed };
  }

  // True only when the database has actually had the staff tables added.
  // Lets the dashboard refuse to switch team mode on against a database where
  // the SQL hasn't been run yet, instead of failing halfway through.
  async function staffTablesReady() {
    if (!isReady()) return false;
    try {
      await query("staff", "select=id&limit=1");
      return true;
    } catch {
      return false;
    }
  }

  // ─── CLEANUP ──────────────────────────────────────────────────────

  function destroy() {
    if (flushTimer) clearInterval(flushTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    flushEvents();
    initialized = false;
    staffKey = null;
    operatorKey = null;
  }

  // ─── PUBLIC API ───────────────────────────────────────────────────

  return {
    init,
    initFromStorage,
    isReady,
    hasEncryption,
    destroy,

    // Encryption
    setMasterPassword: async (password) => {
      if (operatorId) masterKey = await deriveKey(password, operatorId);
    },

    // Profiles
    pushProfile,
    pullProfiles,
    deleteProfile,
    updateProfileStatus,
    updateLoginHealth,
    updateServiceState,

    // Slots
    pushSlot,
    pushSlotBatch,
    pullSlotHistory,
    updateSlotAction,

    // Events
    bufferEvent,
    flushEvents,
    pullEvents,

    // Stats
    pushDailyStat,
    pullDailyStats,
    pushRequestStats,

    // Rate limit
    setRateLimitedAt,
    clearRateLimitedAt,

    // Devices
    getDevices,
    renameDevice,
    deleteDevice,

    // Staff mode (#53)
    isStaffMode: () => !!staffKey,
    updateProfileFields,

    // Staff / team (#52)
    listStaff,
    createStaff,
    updateStaff,
    regenerateStaffKey,
    assignClient,
    assignClients,
    staffTablesReady,

    // Full sync
    fullPull,

    // Getters
    getOperatorId: () => operatorId,
    getDeviceId: () => deviceId,
    getDeviceName: async () => {
      const stored = await chrome.storage.local.get(["__supabase_device_name"]);
      return stored.__supabase_device_name || null;
    },
  };
})();

if (typeof module !== "undefined") module.exports = SupabaseSync;
