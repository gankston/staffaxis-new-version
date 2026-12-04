/**
 * Vacaciones: vienen de la pagina de Capital Humano (CH) y StaffAxis SOLO las lee.
 *
 * RRHH las carga en https://ch.salvitaalimentos.com/vacaciones.html. Cada 15
 * minutos se pide la foto completa a la API de CH y se guarda una copia aca
 * (tablas ch_vacaciones*). Todo lo demas (Excel, StaffAdmin, la app) lee esa
 * copia: si CH no responde, se sigue usando la ultima foto y se muestra de
 * cuando es.
 *
 * La llave va en la variable de entorno CH_VACACIONES_API_KEY, nunca en el
 * codigo. La respuesta trae DNI, nombres y fechas de ingreso: no se loguea.
 *
 * El cruce con StaffAxis es por DNI (solo numeros). Un dia de vacaciones suma
 * 8 h en el Excel, todos los dias (son dias corridos). Si ese dia tambien hay
 * certificado medico, manda el certificado. Solo desde CORTE_VACACIONES.
 */
import { db } from '../db.js';

const URL_CH = 'https://ch.salvitaalimentos.com/api-vacaciones-externa.php';
export const LINK_CH = 'https://ch.salvitaalimentos.com/vacaciones.html';
const CADA_MS = 15 * 60 * 1000;
// Desde cuando las vacaciones cuentan (el dia que se conecto CH). Antes de esta
// fecha no frenan la carga ni cambian la planilla: lo ya liquidado queda igual.
// Es la misma fecha que CORTE_VACACIONES en StaffAdmin (electron/vacaciones.ts).
export const CORTE_VACACIONES = '2026-12-04';
const ISO = /^\d{4}-\d{2}-\d{2}$/;

export async function migrarVacaciones() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS ch_vacaciones (
      id          INTEGER PRIMARY KEY,
      dni         TEXT NOT NULL,
      desde       DATE NOT NULL,
      hasta       DATE NOT NULL,
      dias        INTEGER,
      nota        TEXT,
      anulada     BOOLEAN NOT NULL DEFAULT false,
      cargado_en  TEXT,
      anulado_en  TEXT
    );
    CREATE INDEX IF NOT EXISTS ch_vacaciones_dni ON ch_vacaciones (dni) WHERE NOT anulada;
    CREATE TABLE IF NOT EXISTS ch_vacaciones_personas (
      dni               TEXT PRIMARY KEY,
      legajo            TEXT,
      apellido          TEXT,
      nombre            TEXT,
      ingreso           DATE,
      grupo             TEXT,
      activo            BOOLEAN,
      dias_corresponden NUMERIC,
      dias_tomados      NUMERIC,
      saldo             NUMERIC
    );
    CREATE TABLE IF NOT EXISTS ch_vacaciones_estado (
      id             INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      version        INTEGER,
      generado       TEXT,
      leido_en       TIMESTAMPTZ,
      intentado_en   TIMESTAMPTZ,
      ultimo_error   TEXT
    );
    INSERT INTO ch_vacaciones_estado (id) VALUES (1) ON CONFLICT DO NOTHING;
  `);
}

/** El DNI del empleado solo con numeros, para cruzar con CH (alguna ficha vieja tiene puntos). */
export const DNI_EMPLEADO = `regexp_replace(coalesce(e.dni, ''), '\\D', '', 'g')`;

const soloDigitos = (s) => String(s ?? '').replace(/\D/g, '');
const fecha = (s) => (ISO.test(String(s ?? '').slice(0, 10)) ? String(s).slice(0, 10) : null);

/**
 * Una vuelta de sincronizacion. Devuelve { ok, cambios, version, error }.
 * Nunca tira: un error queda guardado en ch_vacaciones_estado.ultimo_error.
 */
export async function sincronizarVacaciones(log) {
  const llave = process.env.CH_VACACIONES_API_KEY;
  if (!llave) return { ok: false, error: 'Falta la variable CH_VACACIONES_API_KEY' };

  const est = (await db.query('SELECT version FROM ch_vacaciones_estado WHERE id = 1')).rows[0];
  const anterior = est?.version ?? null;
  let datos;
  try {
    const url = anterior != null ? `${URL_CH}?version=${encodeURIComponent(anterior)}` : URL_CH;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${llave}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(res.status === 401 ? 'CH rechazó la llave (401)' : `CH respondió ${res.status}`);
    datos = await res.json();
    if (datos?.status !== 'ok') throw new Error('CH respondió algo inesperado');
  } catch (e) {
    const error = e?.name === 'TimeoutError' ? 'CH no respondió a tiempo' : String(e?.message ?? e);
    await db.query('UPDATE ch_vacaciones_estado SET intentado_en = NOW(), ultimo_error = $1 WHERE id = 1', [error]);
    log?.warn?.(`vacaciones CH: ${error}`);
    return { ok: false, error };
  }

  if (datos.sin_cambios) {
    await db.query(
      'UPDATE ch_vacaciones_estado SET intentado_en = NOW(), leido_en = NOW(), ultimo_error = NULL WHERE id = 1'
    );
    return { ok: true, cambios: false, version: datos.version };
  }

  const personas = Array.isArray(datos.personas) ? datos.personas : [];
  const cargas = Array.isArray(datos.cargas) ? datos.cargas : [];
  // Una foto que no trae nadie es casi seguro un error del otro lado: no se
  // pisa la copia buena con una vacia.
  if (!personas.length && !cargas.length) {
    const error = 'CH mandó una foto vacía; se mantiene la anterior';
    await db.query('UPDATE ch_vacaciones_estado SET intentado_en = NOW(), ultimo_error = $1 WHERE id = 1', [error]);
    return { ok: false, error };
  }

  const cliente = await db.connect();
  try {
    await cliente.query('BEGIN');
    // La foto siempre es completa: se reemplaza todo, con el id de CH como clave.
    await cliente.query('DELETE FROM ch_vacaciones_personas');
    for (const p of personas) {
      const dni = soloDigitos(p.dni);
      if (!dni) continue;
      await cliente.query(
        `INSERT INTO ch_vacaciones_personas
           (dni, legajo, apellido, nombre, ingreso, grupo, activo, dias_corresponden, dias_tomados, saldo)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (dni) DO UPDATE SET legajo = EXCLUDED.legajo, apellido = EXCLUDED.apellido,
           nombre = EXCLUDED.nombre, ingreso = EXCLUDED.ingreso, grupo = EXCLUDED.grupo,
           activo = EXCLUDED.activo, dias_corresponden = EXCLUDED.dias_corresponden,
           dias_tomados = EXCLUDED.dias_tomados, saldo = EXCLUDED.saldo`,
        [dni, p.legajo ?? null, p.apellido ?? null, p.nombre ?? null, fecha(p.ingreso), p.grupo ?? null,
         p.activo !== false, p.dias_corresponden ?? null, p.dias_tomados ?? null, p.saldo ?? null]
      );
    }
    await cliente.query('DELETE FROM ch_vacaciones');
    for (const c of cargas) {
      const dni = soloDigitos(c.dni);
      const desde = fecha(c.desde);
      const hasta = fecha(c.hasta);
      if (!Number.isInteger(Number(c.id)) || !dni || !desde || !hasta) continue;
      await cliente.query(
        `INSERT INTO ch_vacaciones (id, dni, desde, hasta, dias, nota, anulada, cargado_en, anulado_en)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO UPDATE SET dni = EXCLUDED.dni, desde = EXCLUDED.desde, hasta = EXCLUDED.hasta,
           dias = EXCLUDED.dias, nota = EXCLUDED.nota, anulada = EXCLUDED.anulada,
           cargado_en = EXCLUDED.cargado_en, anulado_en = EXCLUDED.anulado_en`,
        [Number(c.id), dni, desde <= hasta ? desde : hasta, desde <= hasta ? hasta : desde,
         c.dias ?? null, c.nota ?? null, c.anulada === true, c.cargado_en ?? null, c.anulado_en ?? null]
      );
    }
    await cliente.query(
      `UPDATE ch_vacaciones_estado SET version = $1, generado = $2, leido_en = NOW(), intentado_en = NOW(), ultimo_error = NULL
       WHERE id = 1`,
      [Number.isInteger(Number(datos.version)) ? Number(datos.version) : null, datos.generado ?? null]
    );
    await cliente.query('COMMIT');
  } catch (e) {
    await cliente.query('ROLLBACK').catch(() => {});
    const error = 'No se pudo guardar la foto de CH: ' + e.message;
    await db.query('UPDATE ch_vacaciones_estado SET intentado_en = NOW(), ultimo_error = $1 WHERE id = 1', [error]);
    log?.error?.(`vacaciones CH: ${error}`);
    return { ok: false, error };
  } finally {
    cliente.release();
  }
  log?.info?.(`vacaciones CH: foto ${datos.version} (${personas.length} personas, ${cargas.length} cargas)`);
  return { ok: true, cambios: true, version: datos.version };
}

/** Arranca la vuelta cada 15 minutos. Solo si esta la llave. */
export function arrancarSincronizacion(log) {
  if (!process.env.CH_VACACIONES_API_KEY) {
    log?.warn?.('vacaciones CH: falta CH_VACACIONES_API_KEY, no se sincroniza');
    return;
  }
  const vuelta = () => sincronizarVacaciones(log).catch((e) => log?.error?.(`vacaciones CH: ${e.message}`));
  vuelta();
  setInterval(vuelta, CADA_MS).unref?.();
}

/** Estado de la copia: de cuando es la foto y si la ultima lectura fallo. */
export async function estadoVacaciones() {
  const r = await db.query('SELECT version, generado, leido_en, intentado_en, ultimo_error FROM ch_vacaciones_estado WHERE id = 1');
  const e = r.rows[0] ?? {};
  return {
    configurado: !!process.env.CH_VACACIONES_API_KEY,
    version: e.version ?? null,
    generado: e.generado ?? null,
    leidoEn: e.leido_en ?? null,
    intentadoEn: e.intentado_en ?? null,
    error: e.ultimo_error ?? null,
    link: LINK_CH,
  };
}

/**
 * Si el empleado esta de vacaciones ese dia, devuelve la carga { desde, hasta }
 * ('YYYY-MM-DD'); si no, null. Se usa para frenar la carga de horas.
 */
export async function vacacionesDelDia(employeeId, date) {
  if (!employeeId || !ISO.test(String(date ?? ''))) return null;
  const r = await db.query(
    `SELECT to_char(v.desde, 'YYYY-MM-DD') AS desde, to_char(v.hasta, 'YYYY-MM-DD') AS hasta
       FROM employees e JOIN ch_vacaciones v ON v.dni = ${DNI_EMPLEADO} AND NOT v.anulada
      WHERE e.id = $1 AND $2::date BETWEEN v.desde AND v.hasta AND $2::date >= '${CORTE_VACACIONES}'
      LIMIT 1`,
    [employeeId, date]
  );
  return r.rows[0] ?? null;
}

const ddmm = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
export const textoBloqueoVacaciones = (v) =>
  `Está de vacaciones del ${ddmm(v.desde)} al ${ddmm(v.hasta)} (cargadas por RRHH en CH). No se le pueden cargar horas esos días.`;
