import type { PostgrestError } from '@supabase/supabase-js';
import { supabase } from './supabase';

/**
 * El contrato `Database` de `src/types/database.ts` solo declara `Tables`, pero
 * supabase-js exige `Tables + Views + Functions` (GenericSchema). Al no
 * cumplirlo, el schema se resuelve a `never`: los SELECT llegan con
 * `data: never` y los `insert()`/`update()` rechazan el payload (TS2353 /
 * `never`). Estos helpers reaplican los tipos reales sin modificar el contrato
 * (prohibido por AGENTS.md).
 *
 * - `withRowType<T>(query)` — tipa la respuesta de cualquier SELECT.
 * - `insertRow(table, row)` — INSERT (todas las tablas).
 * - `updateRow(table, values, match)` — UPDATE con condiciones `eq` (todas las tablas).
 * - Los DELETE con `.eq()` en cadena compilan y no necesitan helper.
 */

type WriteResult<T> = { data: T | null; error: PostgrestError | null };

export async function withRowType<T>(query: PromiseLike<unknown>): Promise<WriteResult<T>> {
  const result = (await query) as unknown as {
    data: unknown;
    error: PostgrestError | null;
  };
  return { data: result.data as T | null, error: result.error };
}

export async function insertRow<T = Record<string, unknown>>(
  table: string,
  row: Record<string, unknown>
): Promise<WriteResult<T>> {
  const builder = supabase.from(table) as unknown as {
    insert(values: Record<string, unknown>): PromiseLike<{
      data: unknown;
      error: PostgrestError | null;
    }>;
  };
  const result = await builder.insert(row);
  return { data: result.data as T | null, error: result.error };
}

export async function updateRow<T = Record<string, unknown>>(
  table: string,
  values: Record<string, unknown>,
  match: Record<string, string>
): Promise<WriteResult<T>> {
  type Chain = PromiseLike<{ data: unknown; error: PostgrestError | null }> & {
    eq(column: string, value: string): Chain;
  };
  const builder = supabase.from(table) as unknown as {
    update(values: Record<string, unknown>): Chain;
  };
  let chain = builder.update(values);
  for (const [column, value] of Object.entries(match)) {
    chain = chain.eq(column, value);
  }
  const result = await chain;
  return { data: result.data as T | null, error: result.error };
}

/**
 * Llamada a una RPC con el esquema degradado de este repo (Database sin
 * `Functions` hace que los argumentos de `supabase.rpc` tipen `undefined`).
 * El cast se hace una sola vez acá, documentado, en lugar de en cada página.
 */
export async function rpcCall<T = unknown>(
  fn: string,
  args: Record<string, unknown>
): Promise<WriteResult<T>> {
  // Importante: llamar como MÉTODO del cliente (client.rpc(...)) para que
  // `this` quede bindeado. Extraer la función (supabase.rpc(...)) lanza un
  // TypeError silencioso porque el método usa this.rest — por eso el clic en
  // "Aprobar" no hacía nada ni mostraba error.
  const client = supabase as unknown as {
    rpc(f: string, a: Record<string, unknown>): PromiseLike<{ data: unknown; error: PostgrestError | null }>;
  };
  const result = await client.rpc(fn, args);
  return { data: result.data as T | null, error: result.error };
}