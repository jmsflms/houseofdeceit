
create table public.hod_whitstable_reservations (
 id uuid primary key default gen_random_uuid(),
 request_token uuid not null unique,
 start_date date not null,
 paying_guests integer not null check (paying_guests between 1 and 15),
 children integer not null check (children between 0 and 14),
 unit_pence integer not null check (unit_pence in (9675,12450,12900,16125,16600,20750)),
 status text not null default 'holding' check(status in ('holding','awaiting_payment','deposit_paid','balance_paid','expired','failed','cancelled')),
 checkout_expires_at timestamptz not null default (now()+interval '35 minutes'),
 stripe_session_id text unique,
 stripe_customer_id text,
 stripe_invoice_id text unique,
 checkout_url text,
 invoice_due_at timestamptz,
 created_at timestamptz not null default now(),
 check (paying_guests+children between 10 and 15),
 check (extract(dow from start_date) in (0,3,5) and extract(year from start_date)=2027)
);
create unique index hod_whitstable_one_booking_per_date on public.hod_whitstable_reservations(start_date) where status in ('holding','awaiting_payment','deposit_paid','balance_paid');
alter table public.hod_whitstable_reservations enable row level security;
revoke all on public.hod_whitstable_reservations from public, anon, authenticated;
grant select,insert,update on public.hod_whitstable_reservations to service_role;
create function public.hod_whitstable_price(p_date date) returns integer
language sql immutable set search_path = '' as $$
 select case when p_date is null or extract(year from p_date)<>2027 or extract(dow from p_date) not in (0,3,5) then null
 else (case when extract(dow from p_date)=5 then 16600 else 12900 end *
 case when exists(select 1 from (values
 ('2027-01-01'::date,'2027-01-03'::date),('2027-05-29'::date,'2027-06-06'::date),
 ('2027-07-22'::date,'2027-08-31'::date),('2027-10-23'::date,'2027-10-31'::date),
 ('2027-12-18'::date,'2028-01-03'::date),('2027-04-30'::date,'2027-05-03'::date)
 ) h(a,b) where p_date<=h.b and p_date+1>=h.a) then 1.25
 when extract(month from p_date)=1 then 0.75 else 1 end)::integer end;
$$;
revoke all on function public.hod_whitstable_price(date) from public, anon, authenticated;
grant execute on function public.hod_whitstable_price(date) to service_role;
create function public.hod_whitstable_reserve(p_date date,p_paying integer,p_children integer,p_token uuid)
returns public.hod_whitstable_reservations
language plpgsql security invoker set search_path = '' as $$
declare r public.hod_whitstable_reservations; price integer;
begin
 -- Serialize check/insert so repeated requests cannot allocate multiple slots.
 perform pg_catalog.pg_advisory_xact_lock(7342051);
 select * into r from public.hod_whitstable_reservations where request_token=p_token;
 if found then
   if r.start_date<>p_date or r.paying_guests<>p_paying or r.children<>p_children then raise exception 'request mismatch'; end if;
   return r;
 end if;
 price:=public.hod_whitstable_price(p_date);
 if price is null or p_date < (now() at time zone 'Europe/London')::date or p_paying is null or p_children is null or p_paying<1 or p_children<0 or p_paying+p_children not between 10 and 15 or p_token is null then raise exception 'invalid booking'; end if;
 if exists(select 1 from public.hod_whitstable_blocks where start_date=p_date) or p_date=any(array['2027-01-01','2027-01-08','2027-01-15','2027-01-22','2027-02-05','2027-02-19','2027-02-26','2027-03-12','2027-03-19','2027-04-02','2027-04-09','2027-04-23','2027-04-30','2027-05-28','2027-08-06','2027-08-13','2027-08-27','2027-09-10']::date[]) then raise exception 'date unavailable'; end if;
 if extract(dow from p_date)<>5 and not exists(select 1 from public.hod_whitstable_offers where start_date=p_date and available is true) then raise exception 'date unavailable'; end if;
 if (select count(*) from public.hod_whitstable_reservations where status in ('holding','awaiting_payment'))>=12 then raise exception 'booking temporarily unavailable'; end if;
 insert into public.hod_whitstable_reservations(start_date,paying_guests,children,unit_pence,request_token)
 values(p_date,p_paying,p_children,price,p_token) returning * into r;
 return r;
end;
$$;
revoke all on function public.hod_whitstable_reserve(date,integer,integer,uuid) from public, anon, authenticated;
grant execute on function public.hod_whitstable_reserve(date,integer,integer,uuid) to service_role;

-- Additional invoice delivery tracking
alter table public.hod_whitstable_reservations add column invoice_sent_at timestamptz;
