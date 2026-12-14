-- APERFY: optional acquisition cost for inventory finance reporting.
-- NULL means the cost has not been entered yet and is intentionally excluded
-- from invested-capital totals until the operator provides it.
alter table public.products
  add column if not exists cost_price numeric(12, 2);

alter table public.products
  drop constraint if exists products_cost_price_nonnegative;

alter table public.products
  add constraint products_cost_price_nonnegative
  check (cost_price is null or cost_price >= 0);

comment on column public.products.cost_price is 'Optional acquisition cost in USD, used for APERFY invested capital reporting.';
