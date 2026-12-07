-- 09-device-running.sql — #100
--
-- What a device is actually running, so a leaked claim can heal itself.
--
-- Two facts already exist and were never compared:
--
--   devices.last_seen                 "this extension is loaded"
--   user_profiles.active_device_id    "this client is claimed by that device"
--
-- The heartbeat stamps `last_seen` every two minutes unconditionally — a
-- dashboard tab sitting open with nothing running stamps it exactly like one
-- that is hunting. The only automatic release keys on device *silence* (ten
-- minutes), so a loaded-but-idle device never looks stale and keeps its claims
-- forever. Fifty-one of them were cleared by hand on production.
--
-- A device runs at most one client, so one nullable column closes the gap: the
-- heartbeat now declares which one, and releases any claim of its own that does
-- not match. The holder is the only party that knows the truth, so the holder is
-- what acts — no new staleness rule, no cross-device guessing.
--
-- null means "running nothing". A row with the column absent (an extension that
-- has not heartbeated since this ran) is treated as "has not said", never as
-- "running nothing" — reading it the other way would label every live claim a
-- leak for up to two minutes after an upgrade.
--
-- Safe to run more than once. Additive and nullable; nothing reads it as
-- required.

alter table public.devices
  add column if not exists running_username text;

comment on column public.devices.running_username is
  'Username this device is currently running (automation or login check), null if idle. Written by the 2-minute heartbeat; used to release claims this device no longer holds. See #100.';

-- Verify: every claim, and whether the holding device agrees it is running it.
--
--   "running"      — holder agrees. Healthy.
--   "NOT RUNNING"  — leaked claim. The holder drops it within two heartbeats.
--   "not reported" — holder has not heartbeated since this migration. Wait 2min.
--
-- select p.username,
--        d.device_name,
--        round(extract(epoch from (now() - d.last_seen)) / 60) as minutes_quiet,
--        case
--          when d.running_username is distinct from null
--               and d.running_username = p.username then 'running'
--          when d.last_seen < now() - interval '10 minutes' then 'device silent'
--          else 'NOT RUNNING'
--        end as holder_says
--   from public.user_profiles p
--   join public.devices d on d.id = p.active_device_id
--  where p.is_active
--  order by minutes_quiet desc;
