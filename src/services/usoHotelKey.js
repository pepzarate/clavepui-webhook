/**
 * Conteo de solicitudes del staff que todavía llegan con x-hotel-key (tarea
 * 4d, paso a del despliegue). Sirve para decidir cuándo poner
 * ACEPTAR_HOTEL_KEY=false: cuando el conteo llegue a cero.
 *
 * Sin datos sensibles: solo la ruta (el patrón, p. ej. /check-ins/:id/editar),
 * el hotel_id, si venía también la sesión y cuántas veces. Nunca la clave.
 *
 *   - log `uso_x_hotel_key` cada USO_HOTEL_KEY_LOG_MS (15 min) con lo del
 *     periodo, solo si hubo alguna;
 *   - GET /admin/uso-hotel-key (x-admin-token): acumulado desde el arranque.
 */
const { logger } = require('../middleware/logger');

const INTERVALO_MS = Number.parseInt(process.env.USO_HOTEL_KEY_LOG_MS) || 15 * 60 * 1000;

const periodo = new Map();
const total = new Map();
const desde = new Date();

function registrar(req, hotelId, conSesion) {
    const ruta = `${req.method} ${req.baseUrl || ''}${req.route?.path ?? req.path}`;
    const llave = JSON.stringify([ruta, hotelId, conSesion]);
    periodo.set(llave, (periodo.get(llave) || 0) + 1);
    total.set(llave, (total.get(llave) || 0) + 1);
}

const aFilas = (mapa) => [...mapa].map(([llave, n]) => {
    const [ruta, hotel_id, con_sesion] = JSON.parse(llave);
    return { ruta, hotel_id, con_sesion, n };
}).sort((a, b) => b.n - a.n);

function resumen() {
    const filas = aFilas(total);
    return { desde: desde.toISOString(), total: filas.reduce((a, f) => a + f.n, 0), por_ruta: filas };
}

const temporizador = setInterval(() => {
    if (periodo.size === 0) return;
    const filas = aFilas(periodo);
    periodo.clear();
    logger.info('Uso de x-hotel-key', {
        type: 'uso_x_hotel_key',
        total: filas.reduce((a, f) => a + f.n, 0),
        por_ruta: filas,
    });
}, INTERVALO_MS);
temporizador.unref();

module.exports = { registrar, resumen };
