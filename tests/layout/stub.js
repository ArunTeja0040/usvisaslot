// Browser-only stub so the real dashboard renders outside the extension.
(function () {
  const CITIES = ["Mumbai","New Delhi","Chennai","Kolkata","Hyderabad"];
  const names = ["jishnusinghprasad","179.lakshmi","AD699852","AkhilMedam181195","anchalchandak7",
    "ANKURDANG","anuk0505","bmedhi16","BomminiJyothi24121995","deepaanshunarang",
    "dhruvk0314i8","himolshah","Kalaiarasan1410","kalkigrace","kanishashah_11",
    "kannan01","kumariayushi","lokesh.ballani","averyveryverylongusername_test","mnp55"];
  const profiles = names.map((u, i) => ({
    username: u, password: "x", name: u,
    email: u + "@gmail.com",
    startDate: "2026-05-18", endDate: "2027-03-31",
    locations: CITIES.slice(0, 3 + (i % 3)),
    visaType: ["H1B","H4","B1/B2"][i % 3],
    applicantCount: (i % 3) + 1,
    agreedPrice: 18000 + i * 1700,
    pricePerPerson: 20000,
    advancePaid: i % 2 ? 18000 : 0,
    captchaMode: "auto",
    serviceState: i === 3 ? "booked" : "",
    portalOfcDate: i < 4 ? "2027-11-16" : "",
    portalConsularDate: i < 4 ? "2027-11-22" : "",
    portalAppointmentsReadAt: i < 4 ? new Date(Date.now() - 7200e3).toISOString() : "",
    currentAppointmentDate: i === 5 ? "2027-06-15" : "",
    excludedDates: i === 2 ? ["2026-12-25","2027-01-01"] : [],
    minimumNoticeDays: i === 2 ? 10 : 0,
  }));
  const store = {
    userProfilesList: profiles,
    userStatuses: { [names[0]]: { status: "cycling", round: 3, errors: 1, updatedAt: Date.now() } },
    activeAutomationUser: names[0],
    eventLog: Array.from({ length: 30 }, (_, i) => ({
      ts: Date.now() - i * 60000, type: "cycle",
      message: "Checked Mumbai — no dates in range for a client with a long name",
      user: names[i % names.length],
    })),
    slotHistory: [], __clientView: "active", __dashboardShowLogs: true,
    __abLoginHealth: {}, __abReleaseWindows: null, __abWindowStats: null,
    __heatRangeDays: 7, __team_mode: false,
  };
  const clone = (o) => JSON.parse(JSON.stringify(o));
  window.chrome = {
    runtime: {
      id: "stub", lastError: null,
      sendMessage: (m, cb) => cb && setTimeout(() => cb({ ok: true }), 0),
      onMessage: { addListener() {}, removeListener() {} },
      getURL: (p) => p,
    },
    storage: {
      local: {
        get(keys, cb) {
          let out = {};
          if (keys == null) out = clone(store);
          else if (typeof keys === "string") out[keys] = clone(store[keys]);
          else if (Array.isArray(keys)) keys.forEach(k => { if (k in store) out[k] = clone(store[k]); });
          else Object.keys(keys).forEach(k => { out[k] = (k in store) ? clone(store[k]) : keys[k]; });
          setTimeout(() => cb && cb(out), 0);
        },
        set(obj, cb) { Object.assign(store, clone(obj)); setTimeout(() => cb && cb(), 0); },
        remove(keys, cb) { [].concat(keys).forEach(k => delete store[k]); setTimeout(() => cb && cb(), 0); },
      },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: { query: (q, cb) => cb && cb([]), create() {}, update() {}, sendMessage() {} },
  };
})();
