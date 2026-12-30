/**
 * Reglas de fees de NexoPass — idéntico, byte a byte, en
 *   `src/lib/fee-rules.ts` (bundle del cliente)
 *   `supabase/functions/_shared/fee-rules.ts` (Deno / Edge Functions)
 *
 * El frontend no puede importar desde `supabase/functions/`, así que el módulo
 * se duplica a propósito (mismo patrón que `tier-status.ts`). Si cambiás la
 * regla, cambiala en los DOS archivos.
 * Spec: odd/tasks/comercial-fees-settlement.md, T4, S3.
 *
 * Tipos propios y estructurales a propósito: el backend no importa
 * `src/types/database.ts`.
 */

/** Quién asume el fee en ventas pagas (`events.fee_payer`). */
export type FeePayer = 'buyer' | 'organizer' | 'split';

export interface FeeConfig {
  fee_payer: FeePayer;
  /** Comisión de NexoPass sobre entradas pagas, en porcentaje (ej. 4 = 4%). */
  platform_fee_percent: number;
  /** % sobre la tanda paga más barata por QR de invitado (ej. 3 = 3%). */
  guest_fee_percent: number;
  /** Monto mínimo por QR de invitado (ej. 300). */
  guest_fee_min: number;
  /** Evento Sponsor NexoPass: platform_fee y guest_fee quedan en $0. */
  is_sponsored: boolean;
}

/**
 * Tasa de referencia de Mercado Pago para ESTIMAR la comisión en el resumen
 * de liquidación: **7.77% IVA incluido**, que es lo que MP cobra con
 * acreditación al instante (verificado en producción: $77.70 sobre $1.000).
 *
 * El valor operativo vive en `public.platform_settings.mp_fee_rate`
 * (migración 0014) y se lee desde ahí; esta constante es sólo el default de
 * arranque y el fallback si la lectura falla. Cambiarla no afecta lo que cobra
 * Mercado Pago.
 */
export const DEFAULT_MP_FEE_RATE = 0.0777;

/** Redondeo contable a 2 decimales (centavos). */
export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Comisión de NexoPass sobre `amount`. $0 si el evento es sponsor. */
export function platformFeeOn(amount: number, cfg: FeeConfig): number {
  if (cfg.is_sponsored) return 0;
  return round2((amount * cfg.platform_fee_percent) / 100);
}

/**
 * Cargo por QR de Invitado / Invitado Especial, siempre A CARGO DEL
 * ORGANIZADOR (nunca se le cobra al invitado).
 *
 *   sponsored          -> $0
 *   con tandas pagas   -> MAX(guest_fee_min, ROUND(precio_mas_barata * pct/100))
 *   sin tandas pagas   -> guest_fee_min  (el máximo anterior ya lo devuelve,
 *                        porque el precio más barata se toma como 0)
 */
export function guestFeePerQr(cfg: FeeConfig, cheapestPaidTierPrice: number | null): number {
  if (cfg.is_sponsored) return 0;
  const base = cheapestPaidTierPrice === null ? 0 : cheapestPaidTierPrice;
  const byPercent = round2((base * cfg.guest_fee_percent) / 100);
  return Math.max(cfg.guest_fee_min, byPercent);
}

export interface PaidSaleBreakdown {
  /** Suma de precios de las tandas. */
  subtotal_amount: number;
  /** Comisión NexoPass cobrada en esta venta (0 si es sponsor). */
  platform_fee_amount: number;
  /** Comisión de Mercado Pago estimada (0 si no hay cobro online). */
  mp_fee_amount: number;
  /** Lo que paga el asistente. */
  total_amount: number;
  /** Lo que le queda al organizador después de todos los fees. */
  organizer_net: number;
}

/**
 * Desglose de una venta paga, congelado al crear la orden (S3.1).
 *
 * - sponsored        -> platform_fee_amount = 0; la comisión de MP se aplica igual.
 * - buyer (gross-up) -> total = neto / (1 - tasa_total), para que el organizador
 *                       reciba el neto intacto.
 * - organizer        -> el asistente paga el precio de la tanda y los fees se
 *                       descuentan del neto.
 * - split            -> el asistente paga el cargo de servicio de la plataforma
 *                       y el organizador absorbe la comisión de MP.
 *
 * `mpFeeRate` defaultea a DEFAULT_MP_FEE_RATE; pasá 0 cuando no haya cobro
 * online (venta en puerta).
 */
export function computePaidSale(
  subtotal: number,
  cfg: FeeConfig,
  mpFeeRate: number = DEFAULT_MP_FEE_RATE
): PaidSaleBreakdown {
  const platformRate = cfg.is_sponsored ? 0 : cfg.platform_fee_percent / 100;
  const mpRate = Math.max(0, mpFeeRate);

  if (cfg.fee_payer === 'buyer') {
    const denominator = 1 - platformRate - mpRate;
    const total = denominator > 0 ? round2(subtotal / denominator) : subtotal;
    const platform = round2(total * platformRate);
    const mp = round2(total * mpRate);
    return {
      subtotal_amount: round2(subtotal),
      platform_fee_amount: platform,
      mp_fee_amount: mp,
      total_amount: total,
      organizer_net: round2(total - platform - mp),
    };
  }

  if (cfg.fee_payer === 'split') {
    const platform = round2(subtotal * platformRate);
    const total = round2(subtotal + platform);
    const mp = round2(total * mpRate);
    return {
      subtotal_amount: round2(subtotal),
      platform_fee_amount: platform,
      mp_fee_amount: mp,
      total_amount: total,
      organizer_net: round2(subtotal - mp),
    };
  }

  // fee_payer === 'organizer'
  const platform = round2(subtotal * platformRate);
  const mp = round2(subtotal * mpRate);
  return {
    subtotal_amount: round2(subtotal),
    platform_fee_amount: platform,
    mp_fee_amount: mp,
    total_amount: round2(subtotal),
    organizer_net: round2(subtotal - platform - mp),
  };
}

/** Precio de la tanda paga más barata del evento, o `null` si no hay ninguna. */
export function cheapestPaidTierPrice(tiers: ReadonlyArray<{ price: number }>): number | null {
  if (tiers.length === 0) return null;
  return tiers.reduce((min, tier) => (tier.price < min ? tier.price : min), tiers[0].price);
}
