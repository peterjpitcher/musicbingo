-- Music Bingo: the phone remote's requests (Peter, 11 December 2026).
--
-- The laptop in the cupboard runs the host console and holds the control
-- lock (live_sessions.controller_id), so it does the timing, the reveals, the
-- auto-skips and the song list. A phone switched to "remote" never holds the
-- lock: each button it presses is queued here, and the console in control
-- claims and carries out the queue about once a second.
--
--   * queue_live_intent: a signed-in, active host or admin queues one request
--     (an action name and small JSON arguments) for a game.
--   * claim_live_intents: only the console in control may claim. It gets the
--     requests from the last 30 seconds, oldest first, and every pending
--     request is marked applied in the same transaction, so nothing runs
--     twice and nothing stale (from before a laptop dropped off the Wi-Fi)
--     runs late. Applied rows older than a day are pruned on the way.
--
-- Reached only through the service role from Route Handlers that have already
-- checked the person (lib/auth/routeGuard.ts); both functions check them again
-- with kit_staff_role_for. RLS on, anon and authenticated revoked, and the
-- restrictive active_staff_gate as on every game table.
--
-- Additive and safe to apply twice; the code before this release never reads
-- it. Rollback:
--   drop function if exists public.claim_live_intents(uuid, uuid, uuid);
--   drop function if exists public.queue_live_intent(uuid, uuid, uuid, text, jsonb);
--   drop table if exists public.live_session_intents;

create table if not exists public.live_session_intents (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.live_sessions (id) on delete cascade,
  device_id uuid not null,
  created_by uuid,
  action text not null check (char_length(action) between 1 and 64),
  args jsonb not null default '{}'::jsonb check (pg_column_size(args) <= 4096),
  created_at timestamptz not null default pg_catalog.now(),
  applied_at timestamptz
);

create index if not exists live_session_intents_pending
  on public.live_session_intents (session_id, id)
  where applied_at is null;

alter table public.live_session_intents enable row level security;
revoke all on table public.live_session_intents from public, anon, authenticated;
grant all on table public.live_session_intents to service_role;

-- The kit's active-staff gate, as on every game table. Created only where
-- the kit sign-in migrations have run (is_active_staff exists): CI also
-- replays the game migrations without them, and there the revokes above are
-- what keep the table closed.
do $gate$
begin
  if to_regprocedure('public.is_active_staff()') is not null then
    drop policy if exists active_staff_gate on public.live_session_intents;
    create policy active_staff_gate on public.live_session_intents
      as restrictive for all to authenticated
      using ((select public.is_active_staff()))
      with check ((select public.is_active_staff()));
  end if;
end;
$gate$;

-- Queue one request from a remote. Returns {ok, id} or {ok: false, reason}
-- where reason is inactive, missing or busy (more than 50 pending requests
-- for the game, which only a runaway client could reach).
create or replace function public.queue_live_intent(
  p_session_id uuid,
  p_device uuid,
  p_user uuid,
  p_action text,
  p_args jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id bigint;
  v_pending integer;
begin
  if p_device is null or coalesce(public.kit_staff_role_for(p_user) in ('admin', 'host'), false) is not true then
    return jsonb_build_object('ok', false, 'reason', 'inactive');
  end if;

  perform 1 from public.live_sessions s where s.id = p_session_id;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'missing');
  end if;

  select count(*) into v_pending
    from public.live_session_intents i
    where i.session_id = p_session_id and i.applied_at is null;
  if v_pending >= 50 then
    return jsonb_build_object('ok', false, 'reason', 'busy');
  end if;

  insert into public.live_session_intents (session_id, device_id, created_by, action, args)
    values (p_session_id, p_device, p_user, p_action, coalesce(p_args, '{}'::jsonb))
    returning id into v_id;
  return jsonb_build_object('ok', true, 'id', v_id);
end;
$$;
revoke all on function public.queue_live_intent(uuid, uuid, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.queue_live_intent(uuid, uuid, uuid, text, jsonb) to service_role;

-- The console in control claims the queue. Returns {ok, intents: [{id,
-- action, args, device_id}]} oldest first, or {ok: false, reason} where reason
-- is inactive, missing or not_controller.
create or replace function public.claim_live_intents(p_session_id uuid, p_device uuid, p_user uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_controller uuid;
  v_intents jsonb;
begin
  if p_device is null or coalesce(public.kit_staff_role_for(p_user) in ('admin', 'host'), false) is not true then
    return jsonb_build_object('ok', false, 'reason', 'inactive');
  end if;

  select s.controller_id into v_controller
    from public.live_sessions s
    where s.id = p_session_id
    for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'missing');
  end if;
  if v_controller is distinct from p_device then
    return jsonb_build_object('ok', false, 'reason', 'not_controller');
  end if;

  with claimed as (
    update public.live_session_intents i
      set applied_at = pg_catalog.now()
      where i.session_id = p_session_id and i.applied_at is null
      returning i.id, i.action, i.args, i.device_id, i.created_at
  )
  select coalesce(
      jsonb_agg(
        jsonb_build_object('id', c.id, 'action', c.action, 'args', c.args, 'device_id', c.device_id)
        order by c.id
      ) filter (where c.created_at > pg_catalog.now() - interval '30 seconds'),
      '[]'::jsonb
    )
    into v_intents
    from claimed c;

  delete from public.live_session_intents i
    where i.session_id = p_session_id
      and i.applied_at < pg_catalog.now() - interval '1 day';

  return jsonb_build_object('ok', true, 'intents', v_intents);
end;
$$;
revoke all on function public.claim_live_intents(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.claim_live_intents(uuid, uuid, uuid) to service_role;
