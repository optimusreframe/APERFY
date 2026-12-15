import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Boxes, Check, Loader2, Package, Save, Search, SlidersHorizontal, TrendingUp, Warehouse } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { useToast } from '@/hooks/use-toast';
import { AdminPageHeader, AdminSurface } from './_shared';

type InventoryRow = { id: string; name_es: string; name_en: string; slug: string; base_price: number; cost_price: number | null; stock_quantity: number; inventory_enabled: boolean; low_stock_threshold: number; is_active: boolean; images: unknown };
type InventoryDraft = { cost_price: number | null; stock_quantity: number; inventory_enabled: boolean };
type InventoryMovement = { id: string; product_id: string; quantity_delta: number; stock_after: number; reason: string; notes: string | null; created_at: string; products?: { name_es?: string | null } | null };

function imageOf(value: unknown) { return Array.isArray(value) && typeof value[0] === 'string' ? value[0] : null; }
function statusOf(product: InventoryRow, stock: number) { if (!product.inventory_enabled) return 'Sin rastrear'; if (stock <= 0) return 'Agotado'; if (stock <= Number(product.low_stock_threshold || 3)) return 'Bajo stock'; return 'Disponible'; }
function statusClass(status: string) { return status === 'Agotado' ? 'text-destructive' : status === 'Bajo stock' ? 'text-amber-400' : 'text-muted-foreground'; }

export default function AdminInventory() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'low' | 'out' | 'untracked'>('all');
  const [saving, setSaving] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, InventoryDraft>>({});

  const { data: products = [], isLoading } = useQuery({
    queryKey: ['admin-inventory'],
    queryFn: async () => {
      const { data, error } = await supabase.from('products').select('id,name_es,name_en,slug,base_price,cost_price,stock_quantity,inventory_enabled,low_stock_threshold,is_active,images').order('name_es');
      if (error) throw error;
      return (data || []) as InventoryRow[];
    },
  });
  const { data: movements = [] } = useQuery({
    queryKey: ['admin-inventory-movements'],
    queryFn: async () => {
      const { data, error } = await supabase.from('inventory_movements').select('id,product_id,quantity_delta,stock_after,reason,notes,created_at,products(name_es)').order('created_at', { ascending: false }).limit(8);
      if (error) throw error;
      return (data || []) as InventoryMovement[];
    },
  });

  const draftFor = (product: InventoryRow): InventoryDraft => drafts[product.id] ?? { cost_price: product.cost_price, stock_quantity: Number(product.stock_quantity || 0), inventory_enabled: product.inventory_enabled };
  const updateDraft = (product: InventoryRow, patch: Partial<InventoryDraft>) => setDrafts((current) => ({ ...current, [product.id]: { ...draftFor(product), ...patch } }));
  const visible = useMemo(() => products.filter((product) => {
    const needle = search.trim().toLowerCase();
    const matchesSearch = !needle || `${product.name_es} ${product.name_en} ${product.slug}`.toLowerCase().includes(needle);
    const draft = drafts[product.id];
    const stock = draft?.stock_quantity ?? Number(product.stock_quantity || 0);
    const enabled = draft?.inventory_enabled ?? product.inventory_enabled;
    const status = !enabled ? 'untracked' : stock <= 0 ? 'out' : stock <= Number(product.low_stock_threshold || 3) ? 'low' : 'available';
    return matchesSearch && (filter === 'all' || status === filter);
  }), [drafts, filter, products, search]);

  const tracked = products.filter((product) => (drafts[product.id]?.inventory_enabled ?? product.inventory_enabled));
  const capital = tracked.reduce((sum, product) => { const draft = draftFor(product); return sum + (draft.cost_price === null ? 0 : Math.max(0, draft.cost_price) * Math.max(0, draft.stock_quantity)); }, 0);
  const projectedRevenue = tracked.reduce((sum, product) => sum + Math.max(0, Number(product.base_price || 0)) * Math.max(0, draftFor(product).stock_quantity), 0);
  const projectedProfit = tracked.reduce((sum, product) => { const draft = draftFor(product); return sum + (draft.cost_price === null ? 0 : (Number(product.base_price || 0) - draft.cost_price) * Math.max(0, draft.stock_quantity)); }, 0);
  const costPending = tracked.filter((product) => draftFor(product).cost_price === null).length;
  const units = tracked.reduce((sum, product) => sum + Math.max(0, draftFor(product).stock_quantity), 0);
  const low = tracked.filter((product) => { const draft = draftFor(product); return draft.stock_quantity > 0 && draft.stock_quantity <= Number(product.low_stock_threshold || 3); }).length;
  const out = tracked.filter((product) => draftFor(product).stock_quantity <= 0).length;
  const pendingCount = Object.keys(drafts).length;

  const saveDrafts = async () => {
    const pending = products.filter((product) => drafts[product.id]);
    if (!pending.length) return;
    setSaving(true);
    try {
      for (const product of pending) {
        const draft = draftFor(product);
        if (draft.cost_price !== product.cost_price || draft.inventory_enabled !== product.inventory_enabled) {
          const { error } = await supabase.from('products').update({ cost_price: draft.cost_price, inventory_enabled: draft.inventory_enabled }).eq('id', product.id);
          if (error) throw error;
        }
        if (draft.stock_quantity !== Number(product.stock_quantity || 0)) {
          const { error } = await supabase.rpc('adjust_inventory_stock', { p_product_id: product.id, p_stock_quantity: draft.stock_quantity, p_notes: 'Ajuste desde Inventory' });
          if (error) throw error;
        }
      }
      setDrafts({});
      await Promise.all([qc.invalidateQueries({ queryKey: ['admin-inventory'] }), qc.invalidateQueries({ queryKey: ['admin-inventory-movements'] }), qc.invalidateQueries({ queryKey: ['admin-counts'] })]);
      toast({ title: 'Cambios guardados', description: `${pending.length} producto${pending.length === 1 ? '' : 's'} actualizado${pending.length === 1 ? '' : 's'}.` });
    } catch (error) {
      toast({ title: 'No se pudieron guardar todos los cambios', description: error instanceof Error ? error.message : 'Error desconocido', variant: 'destructive' });
    } finally { setSaving(false); }
  };

  const metricCards = [
    ['CAPITAL INVERTIDO', `$${capital.toFixed(2)}`, `${units} unidades · ${costPending} costos pendientes`, Warehouse],
    ['VENTA PROYECTADA', `$${projectedRevenue.toFixed(2)}`, 'si se vende todo el stock', Package],
    ['PROFIT PROYECTADO', `$${projectedProfit.toFixed(2)}`, costPending ? `${costPending} costos pendientes` : 'margen bruto potencial', TrendingUp],
    ['PRODUCTOS RASTREADOS', tracked.length, `${products.length - tracked.length} sin control de stock`, Package],
    ['BAJO STOCK', low, 'requieren revisión', SlidersHorizontal],
    ['AGOTADOS', out, 'fuera de disponibilidad', Boxes],
  ];

  return <div className="mx-auto w-full min-w-0 max-w-[1400px] space-y-6">
    <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between"><AdminPageHeader eyebrow="CATÁLOGO · INVENTORY" title="Inventory" description="Los cambios quedan en draft hasta que pulses Guardar cambios." /><Button type="button" onClick={() => void saveDrafts()} disabled={!pendingCount || saving} className="shrink-0"><Save className="mr-2 h-4 w-4" />{saving ? 'Guardando…' : pendingCount ? `Guardar cambios (${pendingCount})` : 'Guardar cambios'}</Button></div>
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{metricCards.map(([label, value, meta, Icon]) => <AdminSurface key={String(label)} className="p-4"><div className="flex items-start justify-between"><span className="text-[10px] font-mono uppercase tracking-[0.18em] text-muted-foreground">{label}</span><Icon className="h-4 w-4 text-primary" /></div><div className="mt-3 font-display text-2xl font-bold tabular-nums">{value}</div><p className="mt-1 text-[11px] text-muted-foreground">{meta}</p></AdminSurface>)}</div>
    <AdminSurface className="overflow-hidden">
      <div className="flex flex-col gap-3 border-b border-border/60 p-4 md:flex-row md:items-center md:justify-between"><div className="relative min-w-0 flex-1 md:max-w-md"><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" /><Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar producto…" className="pl-9" /></div><div className="flex flex-wrap gap-2">{(['all', 'low', 'out', 'untracked'] as const).map((value) => <Button key={value} type="button" size="sm" variant={filter === value ? 'default' : 'outline'} onClick={() => setFilter(value)}>{value === 'all' ? 'Todos' : value === 'low' ? 'Bajo stock' : value === 'out' ? 'Agotados' : 'Sin rastrear'}</Button>)}</div></div>
      <div className="hidden overflow-x-auto md:block"><table className="w-full min-w-[1180px] table-fixed text-sm"><colgroup><col className="w-[29%]" /><col className="w-[12%]" /><col className="w-[9%]" /><col className="w-[10%]" /><col className="w-[16%]" /><col className="w-[10%]" /><col className="w-[11%]" /><col className="w-[8%]" /></colgroup><thead className="bg-muted/20 text-left text-[10px] font-mono uppercase tracking-[0.16em] text-muted-foreground"><tr><th className="px-4 py-3">Producto</th><th className="px-4 py-3">Costo</th><th className="px-4 py-3">Venta</th><th className="px-4 py-3">Profit/u</th><th className="px-4 py-3">Cantidad</th><th className="px-4 py-3">Capital</th><th className="px-4 py-3">Venta total</th><th className="px-4 py-3">Control</th></tr></thead><tbody className="divide-y divide-border/50">{isLoading ? <tr><td colSpan={8} className="px-4 py-10 text-center"><Loader2 className="mx-auto h-5 w-5 animate-spin" /></td></tr> : visible.map((product) => { const draft = draftFor(product); const sale = Number(product.base_price || 0); const value = draft.cost_price === null ? null : draft.stock_quantity * draft.cost_price; const profit = draft.cost_price === null ? null : sale - draft.cost_price; const status = statusOf({ ...product, inventory_enabled: draft.inventory_enabled }, draft.stock_quantity); return <tr key={product.id} className="hover:bg-primary/[0.03]"><td className="px-4 py-3"><div className="flex min-w-0 items-start gap-3"><div className="h-10 w-10 shrink-0 overflow-hidden rounded-lg border border-border bg-muted/20">{imageOf(product.images) && <img src={imageOf(product.images)!} alt="" className="h-full w-full object-cover" />}</div><div className="min-w-0"><div className="break-words font-medium leading-snug">{product.name_es || product.name_en}</div><div className="mt-1 break-all text-xs text-muted-foreground">{product.slug}</div></div></div></td><td className="px-4 py-3"><Input aria-label={`Costo de adquisición de ${product.name_es}`} type="number" min="0" step="0.01" placeholder="Costo" value={draft.cost_price ?? ''} disabled={saving} onChange={(event) => { const raw = event.target.value.trim(); updateDraft(product, { cost_price: raw === '' ? null : Math.max(0, Number(raw)) }); }} className="h-8 w-full min-w-[82px]" /></td><td className="px-4 py-3 tabular-nums">${sale.toFixed(2)}</td><td className={`px-4 py-3 font-medium tabular-nums ${profit !== null && profit >= 0 ? 'text-emerald-400' : 'text-destructive'}`}>{profit === null ? '—' : `$${profit.toFixed(2)}`}</td><td className="px-4 py-3"><div className="flex min-w-0 flex-col items-start gap-1"><Input aria-label={`Stock de ${product.name_es}`} type="number" min="0" value={draft.stock_quantity} disabled={!draft.inventory_enabled || saving} onChange={(event) => updateDraft(product, { stock_quantity: Math.max(0, Number(event.target.value || 0)) })} className="h-8 w-20" /><span className={`whitespace-nowrap text-xs ${statusClass(status)}`}>{status}</span></div></td><td className="px-4 py-3 font-medium tabular-nums">{value === null ? <span className="text-xs text-muted-foreground">Pendiente</span> : `$${value.toFixed(2)}`}</td><td className="px-4 py-3 tabular-nums">${(sale * draft.stock_quantity).toFixed(2)}</td><td className="px-4 py-3"><div className="flex items-center gap-2"><Switch checked={draft.inventory_enabled} disabled={saving} onCheckedChange={(checked) => updateDraft(product, { inventory_enabled: checked })} /><span className="text-xs text-muted-foreground">{draft.inventory_enabled ? <Check className="inline h-3 w-3 text-primary" /> : 'Activar'}</span></div></td></tr>; })}</tbody></table></div>
      <div className="space-y-3 p-3 md:hidden">{isLoading ? <div className="py-10 text-center"><Loader2 className="mx-auto h-5 w-5 animate-spin" /></div> : visible.map((product) => { const draft = draftFor(product); const sale = Number(product.base_price || 0); const value = draft.cost_price === null ? null : draft.stock_quantity * draft.cost_price; const profit = draft.cost_price === null ? null : sale - draft.cost_price; const status = statusOf({ ...product, inventory_enabled: draft.inventory_enabled }, draft.stock_quantity); return <div key={product.id} className="rounded-2xl border border-border/70 bg-background/40 p-4"><div className="flex items-start gap-3"><div className="h-12 w-12 shrink-0 overflow-hidden rounded-xl border border-border bg-muted/20">{imageOf(product.images) && <img src={imageOf(product.images)!} alt="" className="h-full w-full object-cover" />}</div><div className="min-w-0"><p className="font-medium leading-tight">{product.name_es || product.name_en}</p><p className="mt-1 break-all text-xs text-muted-foreground">{product.slug}</p><span className={`mt-2 inline-flex rounded-full px-2 py-0.5 text-[10px] font-medium ${status === 'Agotado' ? 'bg-destructive/10 text-destructive' : status === 'Bajo stock' ? 'bg-amber-400/10 text-amber-300' : 'bg-primary/10 text-primary'}`}>{status}</span></div></div><div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 border-t border-border/60 pt-3 text-sm"><div><p className="text-[10px] uppercase tracking-wider text-muted-foreground">Venta</p><p className="mt-1 font-semibold tabular-nums">${sale.toFixed(2)}</p></div><div><p className="text-[10px] uppercase tracking-wider text-muted-foreground">Profit/u</p><p className={`mt-1 font-semibold tabular-nums ${profit !== null && profit >= 0 ? 'text-emerald-400' : 'text-destructive'}`}>{profit === null ? 'Pendiente' : `$${profit.toFixed(2)}`}</p></div><div><p className="text-[10px] uppercase tracking-wider text-muted-foreground">Capital</p><p className="mt-1 font-semibold tabular-nums">{value === null ? 'Pendiente' : `$${value.toFixed(2)}`}</p></div><div><p className="text-[10px] uppercase tracking-wider text-muted-foreground">Venta total</p><p className="mt-1 font-semibold tabular-nums">${(sale * draft.stock_quantity).toFixed(2)}</p></div></div><div className="mt-4 grid grid-cols-2 gap-3 border-t border-border/60 pt-3"><label className="text-xs text-muted-foreground">Costo de adquisición<Input aria-label={`Costo de adquisición de ${product.name_es}`} type="number" min="0" step="0.01" placeholder="Costo" value={draft.cost_price ?? ''} disabled={saving} onChange={(event) => { const raw = event.target.value.trim(); updateDraft(product, { cost_price: raw === '' ? null : Math.max(0, Number(raw)) }); }} className="mt-1 h-9" /></label><label className="text-xs text-muted-foreground">Cantidad<Input aria-label={`Stock de ${product.name_es}`} type="number" min="0" value={draft.stock_quantity} disabled={!draft.inventory_enabled || saving} onChange={(event) => updateDraft(product, { stock_quantity: Math.max(0, Number(event.target.value || 0)) })} className="mt-1 h-9" /></label></div><div className="mt-3 flex items-center justify-between border-t border-border/60 pt-3 text-xs text-muted-foreground"><span>Control de inventario</span><div className="flex items-center gap-2"><Switch checked={draft.inventory_enabled} disabled={saving} onCheckedChange={(checked) => updateDraft(product, { inventory_enabled: checked })} /><span>{draft.inventory_enabled ? <Check className="inline h-3 w-3 text-primary" /> : 'Activar'}</span></div></div></div>; })}</div>
      {!isLoading && visible.length === 0 && <p className="px-4 py-10 text-center text-sm text-muted-foreground">No hay productos que coincidan con este filtro.</p>}
    </AdminSurface>
    <AdminSurface className="overflow-hidden"><div className="border-b border-border/60 p-4"><h2 className="font-display text-base font-semibold">Movimientos recientes</h2><p className="mt-1 text-xs text-muted-foreground">Ajustes manuales y movimientos generados por pedidos.</p></div><div className="divide-y divide-border/50">{movements.length === 0 ? <p className="p-5 text-sm text-muted-foreground">Aún no hay movimientos registrados.</p> : movements.map((movement) => <div key={movement.id} className="flex items-center justify-between gap-4 px-4 py-3"><div><div className="text-sm font-medium">{movement.products?.name_es || 'Producto'}</div><div className="text-xs text-muted-foreground">{movement.notes || movement.reason} · {new Date(movement.created_at).toLocaleString()}</div></div><div className={`font-mono text-sm ${movement.quantity_delta >= 0 ? 'text-emerald-400' : 'text-amber-400'}`}>{movement.quantity_delta >= 0 ? '+' : ''}{movement.quantity_delta} <span className="text-muted-foreground">→ {movement.stock_after}</span></div></div>)}</div></AdminSurface>
  </div>;
}
