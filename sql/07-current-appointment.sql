-- 07-current-appointment.sql — #97
--
-- The date a client already holds, so we never take one that is no improvement.
--
-- Most clients are rescheduling. A slot inside their range but on or after the
-- appointment they already hold is not an improvement — taking it spends the
-- booking and can lose them the date they had. The operator used to avoid this
-- by setting the range end before the current appointment by hand, which has to
-- be redone every time that appointment moves and is silent when forgotten.
--
-- Empty for a client booking for the first time, which reads as "no rule".
--
-- Safe to run more than once. Additive and nullable.

alter table public.user_profiles
  add column if not exists current_appointment_date date;

comment on column public.user_profiles.current_appointment_date is
  '#97 The appointment this client already holds. Any slot on or after it is refused as no improvement. NULL means they hold none.';
