/**
 * Estado efectivo de una tanda de entrada (ticket tier).
 *
 * Esta implementación es idéntica, byte a byte, a la del backend:
 *   `supabase/functions/_shared/tier-status.ts`
 * Ambos archivos se mantienen a propósito duplicados porque el bundle del cliente
 * no puede importar desde `supabase/functions/`. Si cambiás la regla, cambiala en
 * los DOS archivos (Spec: odd/tasks/tandas-sectores-auto-advance.md, T2, S2).
 */

/** Zona horaria de referencia para toda la visualización de fechas. */
export const TIER_TIME_ZONE = 'America/Argentina/Buenos_Aires';
export const TIER_LOCALE = 'es-AR';

export type TierStatus =
  | 'upcoming'
  | 'active'
  | 'active_by_sellout'
  | 'sold_out'
  | 'finalized';

export const TIER_STATUS_LABELS: Record<TierStatus, string> = {
  upcoming: 'Próximamente',
  active: 'Activa',
  active_by_sellout: 'Activa por agotamiento',
  sold_out: 'Agotada (SOLD OUT)',
  finalized: 'Finalizada',
};

/** Subconjunto de columnas de `public.ticket_tiers` que exige la regla. */
export interface TierStatusSource {
  id: string;
  sector?: string | null;
  sort_order?: number | null;
  quota: number;
  sold_count: number;
  reserved_count: number;
  starts_at?: string | null;
  ends_at?: string | null;
  auto_advance?: boolean | null;
}

export interface TierStatusView {
  status: TierStatus;
  label: string;
  /** `true` solo para `Activa` y `Activa por agotamiento`: habilita la compra. */
  selectable: boolean;
}

/** Estado por defecto en SQL: `auto_advance boolean not null default true`. */
function isAutoAdvance(tier: TierStatusSource): boolean {
  return tier.auto_advance !== false;
}

function toMillis(value?: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** `sold_count + reserved_count >= capacity` (capacidad real = columna `quota`). */
export function isTierSoldOut(tier: TierStatusSource): boolean {
  return tier.sold_count + tier.reserved_count >= tier.quota;
}

/** `starts_at === null || now >= starts_at`. */
export function isTierInWindow(tier: TierStatusSource, now: number): boolean {
  const startsAt = toMillis(tier.starts_at);
  return startsAt === null || now >= startsAt;
}

/** `ends_at !== null && now > ends_at`. */
export function isTierFinalized(tier: TierStatusSource, now: number): boolean {
  const endsAt = toMillis(tier.ends_at);
  return endsAt !== null && now > endsAt;
}

/**
 * Orden secuencial de las preventas dentro del sector: `sort_order ASC`.
 * La ordenación es estable (ES2019+), así que los empates conservan el
 * orden del arreglo recibido.
 */
export function compareTiers(a: TierStatusSource, b: TierStatusSource): number {
  return (a.sort_order ?? 0) - (b.sort_order ?? 0);
}

/**
 * Regla efectiva, evaluada agrupando por `sector` y ordenando por `sort_order ASC`:
 *  - `sold_out`   → `sold_count + reserved_count >= capacity`
 *  - `finalized`  → `ends_at !== null && now > ends_at` (y no agotada)
 *  - `active`     → no agotada ni finalizada, y (ventana de fechas abierta
 *                   **o** `auto_advance` con la tanda inmediatamente anterior
 *                   `sold_out`/`finalized` sin otra tanda previa aún activa)
 *  - `upcoming`   → cualquier otro caso
 */
export function computeTierStatuses(
  tiers: readonly TierStatusSource[],
  now: number = Date.now(),
): Map<string, TierStatusView> {
  const views = new Map<string, TierStatusView>();
  const sorted = [...tiers].sort(compareTiers);

  const sectors = new Map<string, TierStatusSource[]>();
  for (const tier of sorted) {
    const sector = tier.sector ?? 'General';
    const bucket = sectors.get(sector);
    if (bucket) bucket.push(tier);
    else sectors.set(sector, [tier]);
  }

  for (const bucket of sectors.values()) {
    let previousStatus: TierStatus | null = null;
    let anyEarlierActive = false;

    for (const tier of bucket) {
      let status: TierStatus;
      if (isTierSoldOut(tier)) {
        status = 'sold_out';
      } else if (isTierFinalized(tier, now)) {
        status = 'finalized';
      } else if (isTierInWindow(tier, now)) {
        status = 'active';
      } else if (
        isAutoAdvance(tier) &&
        previousStatus !== null &&
        (previousStatus === 'sold_out' || previousStatus === 'finalized') &&
        !anyEarlierActive
      ) {
        status = 'active_by_sellout';
      } else {
        status = 'upcoming';
      }

      views.set(tier.id, {
        status,
        label: TIER_STATUS_LABELS[status],
        selectable: status === 'active' || status === 'active_by_sellout',
      });

      if (status === 'active' || status === 'active_by_sellout') {
        anyEarlierActive = true;
      }
      previousStatus = status;
    }
  }

  return views;
}

export interface TierSectorGroup<T extends TierStatusSource = TierStatusSource> {
  sector: string;
  tiers: T[];
}

/** Tandas agrupadas por `sector`, cada grupo ordenado por `sort_order ASC`. */
export function groupTiersBySector<T extends TierStatusSource>(
  tiers: readonly T[],
): TierSectorGroup<T>[] {
  const sorted = [...tiers].sort(compareTiers);
  const groups = new Map<string, T[]>();
  for (const tier of sorted) {
    const sector = tier.sector ?? 'General';
    const bucket = groups.get(sector);
    if (bucket) bucket.push(tier);
    else groups.set(sector, [tier]);
  }
  return [...groups.entries()].map(([sector, groupTiers]) => ({
    sector,
    tiers: groupTiers,
  }));
}

function formatInstant(value?: string | null): string | null {
  const millis = toMillis(value);
  if (millis === null) return null;
  return new Intl.DateTimeFormat(TIER_LOCALE, {
    timeZone: TIER_TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(millis));
}

/** Rango de vigencia en `es-AR` / `America/Argentina/Buenos_Aires`, o `null`. */
export function formatTierDateRange(tier: TierStatusSource): string | null {
  const start = formatInstant(tier.starts_at);
  const end = formatInstant(tier.ends_at);
  if (start && end) return `${start} – ${end}`;
  if (start) return `Desde ${start}`;
  if (end) return `Hasta ${end}`;
  return null;
}
