create or replace function public.adjust_inventory_stock(
  p_product_id uuid,
  p_stock_quantity integer,
  p_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  current_stock integer;
  next_stock integer;
  delta integer;
begin
  if not public.has_role(auth.uid(), 'admin') then
    raise exception 'Admin access required';
  end if;
  if p_stock_quantity < 0 then
    raise exception 'Stock cannot be negative';
  end if;

  select stock_quantity into current_stock from public.products where id = p_product_id for update;
  if current_stock is null then raise exception 'Product not found'; end if;
  next_stock := p_stock_quantity;
  delta := next_stock - current_stock;
  update public.products set stock_quantity = next_stock, inventory_enabled = true, updated_at = now() where id = p_product_id;
  if delta <> 0 then
    insert into public.inventory_movements(product_id, quantity_delta, stock_after, reason, notes, actor_id)
    values (p_product_id, delta, next_stock, 'manual_adjustment', nullif(trim(p_notes), ''), auth.uid());
  end if;
  return jsonb_build_object('product_id', p_product_id, 'stock_quantity', next_stock, 'quantity_delta', delta);
end;
$$;

revoke all on function public.adjust_inventory_stock(uuid, integer, text) from public, anon;
grant execute on function public.adjust_inventory_stock(uuid, integer, text) to authenticated;
