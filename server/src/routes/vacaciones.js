import { db } from '../db.js';
import { verifyAdmin } from '../middleware/auth.js';
import { DNI_EMPLEADO, estadoVacaciones, sincronizarVacaciones } from '../lib/vacaciones.js';

// Vacaciones de CH (ver lib/vacaciones.js). Todo de solo lectura: se cargan y
// se corrigen en la pagina de CH, nunca aca.

const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function vacacionesRoutes(app) {

  // GET /api/admin/vacaciones?sector_id=X&start_date=&end_date=
  // GET /api/admin/vacaciones?employee_id=X
  // Mismo formato que /api/admin/certificados: cada carga con sus `fechas`
  // (solo las que caen en el rango), para que el Excel las trate igual.
  app.get('/api/admin/vacaciones', { preHandler: verifyAdmin }, async (req, reply) => {
    const { sector_id, employee_id, start_date, end_date } = req.query ?? {};
    if (!sector_id && !employee_id) return reply.status(400).send({ error: 'Falta sector_id o employee_id' });
    if ((sector_id && !UUID.test(sector_id)) || (employee_id && !UUID.test(employee_id))) {
      return reply.status(400).send({ error: 'sector_id o employee_id inválido' });
    }
    if ((start_date && !FECHA.test(start_date)) || (end_date && !FECHA.test(end_date))) {
      return reply.status(400).send({ error: 'Rango de fechas inválido' });
    }
    const params = [start_date || '1900-01-01', end_date || '2999-12-31'];
    let filtro = '';
    if (sector_id)   { params.push(sector_id);   filtro += ` AND e.sector_id = $${params.length}`; }
    if (employee_id) { params.push(employee_id); filtro += ` AND e.id = $${params.length}`; }
    const r = await db.query(
      `SELECT v.id, e.id AS employee_id, to_char(v.desde, 'YYYY-MM-DD') AS desde,
              to_char(v.hasta, 'YYYY-MM-DD') AS hasta, v.dias, v.nota,
              (SELECT array_agg(to_char(d, 'YYYY-MM-DD') ORDER BY d)
                 FROM generate_series(GREATEST(v.desde, $1::date), LEAST(v.hasta, $2::date), interval '1 day') d) AS fechas
         FROM ch_vacaciones v
         JOIN employees e ON ${DNI_EMPLEADO} = v.dni
        WHERE NOT v.anulada AND v.hasta >= $1::date AND v.desde <= $2::date ${filtro}
        ORDER BY v.desde DESC`,
      params
    );
    return reply.send({
      vacaciones: r.rows.map((x) => ({ ...x, fechas: x.fechas ?? [] })),
      foto: await estadoVacaciones(),
    });
  });

  // GET /api/admin/vacaciones/resumen — para el panel de StaffAdmin:
  // quien esta de vacaciones hoy, quien sale en los proximos 15 dias, de cuando
  // es la foto y las cargas de CH cuyo DNI no esta en StaffAxis.
  app.get('/api/admin/vacaciones/resumen', { preHandler: verifyAdmin }, async (_req, reply) => {
    const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());
    const cargas = await db.query(
      `SELECT v.id, v.dni, to_char(v.desde, 'YYYY-MM-DD') AS desde, to_char(v.hasta, 'YYYY-MM-DD') AS hasta,
              v.dias, v.nota, p.apellido, p.nombre, p.saldo,
              (SELECT json_agg(json_build_object('employee_id', e.id, 'empleado', e.last_name || ' ' || e.first_name,
                                                 'sector', s.name, 'activo', e.is_active)
                               ORDER BY e.is_active DESC)
                 FROM employees e LEFT JOIN sectors s ON s.id = e.sector_id
                WHERE ${DNI_EMPLEADO} = v.dni) AS fichas
         FROM ch_vacaciones v
         LEFT JOIN ch_vacaciones_personas p ON p.dni = v.dni
        WHERE NOT v.anulada AND v.hasta >= $1::date AND v.desde <= $1::date + 15
        ORDER BY v.desde, p.apellido`,
      [hoy]
    );
    const filas = cargas.rows.map((c) => ({ ...c, fichas: c.fichas ?? [] }));
    return reply.send({
      hoy,
      foto: await estadoVacaciones(),
      deVacaciones: filas.filter((c) => c.desde <= hoy),
      proximas: filas.filter((c) => c.desde > hoy),
      sinFicha: filas.filter((c) => !c.fichas.length),
    });
  });

  // GET /api/admin/vacaciones/empleado/:id — la ficha: lo que le corresponde,
  // lo tomado, el saldo y todas sus cargas (tambien las anuladas, para el historial).
  app.get('/api/admin/vacaciones/empleado/:id', { preHandler: verifyAdmin }, async (req, reply) => {
    if (!UUID.test(req.params.id)) return reply.status(400).send({ error: 'id inválido' });
    const e = await db.query(`SELECT ${DNI_EMPLEADO} AS dni FROM employees e WHERE e.id = $1`, [req.params.id]);
    if (!e.rows[0]) return reply.status(404).send({ error: 'Empleado no encontrado' });
    const dni = e.rows[0].dni;
    const persona = dni
      ? (await db.query(
          `SELECT legajo, apellido, nombre, to_char(ingreso, 'YYYY-MM-DD') AS ingreso, grupo, activo,
                  dias_corresponden::float AS dias_corresponden, dias_tomados::float AS dias_tomados, saldo::float AS saldo
             FROM ch_vacaciones_personas WHERE dni = $1`, [dni])).rows[0] ?? null
      : null;
    const cargas = dni
      ? (await db.query(
          `SELECT id, to_char(desde, 'YYYY-MM-DD') AS desde, to_char(hasta, 'YYYY-MM-DD') AS hasta, dias, nota,
                  anulada, cargado_en, anulado_en
             FROM ch_vacaciones WHERE dni = $1 ORDER BY desde DESC`, [dni])).rows
      : [];
    return reply.send({ persona, cargas, foto: await estadoVacaciones() });
  });

  // POST /api/admin/vacaciones/sincronizar — leer CH ya, sin esperar la vuelta.
  app.post('/api/admin/vacaciones/sincronizar', { preHandler: verifyAdmin }, async (req, reply) => {
    const r = await sincronizarVacaciones(req.log);
    return reply.status(r.ok ? 200 : 502).send({ ...r, foto: await estadoVacaciones() });
  });
}
