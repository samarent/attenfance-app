create extension if not exists pgcrypto;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  full_name text not null,
  title text not null default '',
  role text not null default 'employee' check (role in ('admin', 'employee')),
  phone text,
  branch text not null default '',
  latitude double precision not null default 21.6085 check (latitude between -90 and 90),
  longitude double precision not null default 39.1982 check (longitude between -180 and 180),
  allowed_radius integer not null default 200 check (allowed_radius between 10 and 10000),
  base_salary numeric(12,2) not null default 0 check (base_salary >= 0),
  housing_allowance numeric(12,2) not null default 0 check (housing_allowance >= 0),
  transport_allowance numeric(12,2) not null default 0 check (transport_allowance >= 0),
  hire_date date not null default current_date,
  created_at timestamptz not null default now()
);

create or replace function public.create_employee_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, email, full_name)
  values (new.id, new.email, coalesce(new.raw_user_meta_data ->> 'full_name', new.email))
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_profile on auth.users;
create trigger on_auth_user_created_profile
  after insert on auth.users
  for each row execute function public.create_employee_profile();

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid()) and role = 'admin'
  );
$$;

create table if not exists public.attendance (
  id uuid primary key default gen_random_uuid(),
  employee_id uuid not null references public.profiles(id) on delete cascade,
  work_date date not null default current_date,
  check_in timestamptz,
  check_out timestamptz,
  latitude double precision not null,
  longitude double precision not null,
  distance_meters integer not null check (distance_meters >= 0),
  created_at timestamptz not null default now(),
  unique (employee_id, work_date),
  check (check_out is null or check_in is not null)
);

create or replace function public.record_attendance(
  p_action text,
  p_latitude double precision,
  p_longitude double precision
)
returns public.attendance
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_profile public.profiles%rowtype;
  v_distance integer;
  v_record public.attendance%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  if p_action is null or p_action not in ('IN', 'OUT')
     or p_latitude is null or p_longitude is null
     or p_latitude not between -90 and 90
     or p_longitude not between -180 and 180 then
    raise exception 'Invalid attendance action or coordinates';
  end if;

  select * into v_profile from public.profiles where id = auth.uid();
  if not found or v_profile.role <> 'employee' then
    raise exception 'Employee profile not found';
  end if;

  v_distance := round(6371000 * 2 * asin(sqrt(
    power(sin(radians(p_latitude - v_profile.latitude) / 2), 2)
    + cos(radians(v_profile.latitude)) * cos(radians(p_latitude))
    * power(sin(radians(p_longitude - v_profile.longitude) / 2), 2)
  )))::integer;

  if v_distance > v_profile.allowed_radius then
    raise exception 'Outside the allowed work location';
  end if;

  if p_action = 'IN' then
    insert into public.attendance (
      employee_id, work_date, check_in, latitude, longitude, distance_meters
    ) values (
      auth.uid(), (now() at time zone 'Asia/Riyadh')::date, now(), p_latitude, p_longitude, v_distance
    )
    returning * into v_record;
  else
    update public.attendance
    set check_out = now()
    where employee_id = auth.uid()
      and work_date = (now() at time zone 'Asia/Riyadh')::date
      and check_in is not null
      and check_out is null
    returning * into v_record;
    if not found then
      raise exception 'No open attendance record for today';
    end if;
  end if;
  return v_record;
end;
$$;

revoke all on function public.record_attendance(text, double precision, double precision) from public;
grant execute on function public.record_attendance(text, double precision, double precision) to authenticated;

create table if not exists public.payroll (
  id uuid primary key default gen_random_uuid(),
  employee_id uuid not null references public.profiles(id) on delete cascade,
  period date not null check (extract(day from period) = 1),
  base_salary numeric(12,2) not null check (base_salary >= 0),
  allowances numeric(12,2) not null default 0 check (allowances >= 0),
  deductions numeric(12,2) not null default 0 check (deductions >= 0),
  net_salary numeric(12,2) generated always as (base_salary + allowances - deductions) stored,
  status text not null default 'unpaid' check (status in ('paid', 'unpaid')),
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  unique (employee_id, period),
  check (deductions <= base_salary + allowances),
  check ((status = 'paid' and paid_at is not null) or (status = 'unpaid' and paid_at is null))
);

create or replace function public.set_payroll_paid_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'paid' then
    new.paid_at := coalesce(new.paid_at, now());
  else
    new.paid_at := null;
  end if;
  return new;
end;
$$;

drop trigger if exists payroll_set_paid_at on public.payroll;
create trigger payroll_set_paid_at
  before insert or update of status on public.payroll
  for each row execute function public.set_payroll_paid_at();

create table if not exists public.leave_requests (
  id uuid primary key default gen_random_uuid(),
  employee_id uuid not null references public.profiles(id) on delete cascade,
  leave_type text not null check (leave_type in ('annual', 'sick', 'unpaid', 'other')),
  start_date date not null,
  end_date date not null,
  reason text not null default '',
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reviewed_by uuid references public.profiles(id),
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  check (end_date >= start_date),
  check ((status = 'pending' and reviewed_by is null and reviewed_at is null)
      or (status <> 'pending' and reviewed_by is not null and reviewed_at is not null))
);

alter table public.profiles enable row level security;
alter table public.attendance enable row level security;
alter table public.payroll enable row level security;
alter table public.leave_requests enable row level security;

drop policy if exists "profiles select self or admin" on public.profiles;
create policy "profiles select self or admin" on public.profiles
  for select to authenticated using (id = (select auth.uid()) or (select public.is_admin()));
drop policy if exists "profiles admin update" on public.profiles;
create policy "profiles admin update" on public.profiles
  for update to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));

drop policy if exists "attendance select self or admin" on public.attendance;
create policy "attendance select self or admin" on public.attendance
  for select to authenticated using (employee_id = (select auth.uid()) or (select public.is_admin()));

drop policy if exists "payroll select self or admin" on public.payroll;
create policy "payroll select self or admin" on public.payroll
  for select to authenticated using (employee_id = (select auth.uid()) or (select public.is_admin()));
drop policy if exists "payroll admin insert" on public.payroll;
create policy "payroll admin insert" on public.payroll
  for insert to authenticated with check ((select public.is_admin()));
drop policy if exists "payroll admin update" on public.payroll;
create policy "payroll admin update" on public.payroll
  for update to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
drop policy if exists "payroll admin delete" on public.payroll;
create policy "payroll admin delete" on public.payroll
  for delete to authenticated using ((select public.is_admin()));

drop policy if exists "leave select self or admin" on public.leave_requests;
create policy "leave select self or admin" on public.leave_requests
  for select to authenticated using (employee_id = (select auth.uid()) or (select public.is_admin()));
drop policy if exists "employee request leave" on public.leave_requests;
create policy "employee request leave" on public.leave_requests
  for insert to authenticated with check (
    employee_id = (select auth.uid()) and status = 'pending'
    and reviewed_by is null and reviewed_at is null
    and start_date >= (now() at time zone 'Asia/Riyadh')::date
  );
drop policy if exists "admin review leave" on public.leave_requests;
create policy "admin review leave" on public.leave_requests
  for update to authenticated using ((select public.is_admin()))
  with check (
    (select public.is_admin())
    and status in ('approved', 'rejected')
    and reviewed_by = (select auth.uid())
    and reviewed_at is not null
  );

revoke insert, update, delete on public.attendance from anon, authenticated;
revoke insert, delete on public.profiles from anon, authenticated;
grant select, update on public.profiles to authenticated;
grant select on public.attendance to authenticated;
grant select, insert, update, delete on public.payroll to authenticated;
grant select, insert, update on public.leave_requests to authenticated;
grant execute on function public.is_admin() to authenticated;
revoke all on function public.is_admin() from public;
