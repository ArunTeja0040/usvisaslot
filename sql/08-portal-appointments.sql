-- 08-portal-appointments.sql — #98
--
-- The appointments a client already holds, read from the portal rather than
-- typed.
--
-- #97 added a typed current-appointment date so we never take a slot that is no
-- improvement. Typed, it goes stale the moment a client is rescheduled, and it
-- fails silently: a wrong date either refuses good slots or lets through
-- useless ones, with nothing on screen saying which.
--
-- The portal home page carries both, in one element:
--
--   <p id="appointment-card">OFC: Tuesday, November 16, 2027 08:30 AM<br>
--                            Consular: Monday, November 22, 2027 08:00 AM</p>
--
-- and omits the element entirely for a client holding none. The login sweep
-- already lands on that page, so reading it costs no extra requests.
--
-- Two dates, because the portal books two appointments and which one matters
-- depends on which is being hunted: the OFC date on /ofc-schedule, the consular
-- date on /schedule.
--
-- `portal_appointments_read_at` is what keeps the figure honest: a date read
-- three weeks ago, shown with no date beside it, looks as authoritative as one
-- read this morning.
--
-- Safe to run more than once. Additive and nullable.

alter table public.user_profiles
  add column if not exists portal_ofc_date             date,
  add column if not exists portal_consular_date        date,
  add column if not exists portal_appointments_read_at timestamptz;

comment on column public.user_profiles.portal_ofc_date is
  '#98 OFC appointment this client already holds, read from the portal home page. NULL means none was shown.';
comment on column public.user_profiles.portal_consular_date is
  '#98 Consular appointment this client already holds, read from the portal home page. NULL means none was shown.';
comment on column public.user_profiles.portal_appointments_read_at is
  '#98 When the two dates above were last read. Shown beside them so a stale reading is visibly stale.';
