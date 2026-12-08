/**
 * Pruebas de la tarea 4d: autenticación del staff solo por sesión, tokens de
 * staff y de la PUI separados, matriz de permisos por rol en el servidor y
 * la pui_clave fuera de toda respuesta del staff.
 *
 *   npm run test:auth   (con el backend corriendo: Postgres; Redis no hace falta)
 *
 * Variables (las mismas que usa el backend):
 *   JWT_SECRET_STAFF, JWT_SECRET_PUI   para firmar tokens de prueba
 *   ADMIN_TOKEN                        para GET /admin/uso-hotel-key
 *   TEST_ACEPTA_HOTEL_KEY=false        si el backend corre con
 *                                      ACEPTAR_HOTEL_KEY=false (paso b)
 *
 * Crea sus hoteles y usuarios (inventados) y los borra al final. No llama a
 * la PUI: el único hotel "real" (no de prueba) no tiene gov_pui_clave.
 */
require('dotenv').config({ quiet: true });
const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { pool, withAdminContext, withHotelContext } = require('../src/db');
const { firmarTokenStaff, firmarTokenPui } = require('../src/middleware/auth');
const { generarClave, REGLA_MANUAL } = require('../src/scripts/rotar-pui-clave');

const BASE_URL = process.env.TEST_URL || 'http://localhost:8080';
const ACEPTA_CLAVE = process.env.TEST_ACEPTA_HOTEL_KEY !== 'false';
const ZONA = 'America/Mexico_City';
let fallas = 0;
function caso(nombre, ok, detalle = '') {
    if (!ok) fallas++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${nombre}${detalle ? ` — ${detalle}` : ''}`);
}

const hoy = () => new Date().toLocaleDateString('en-CA', { timeZone: ZONA });
const ayer = () => new Date(Date.now() - 86400000).toLocaleDateString('en-CA', { timeZone: ZONA });

async function crearHotel(sufijo, { prueba = true } = {}) {
    const id = crypto.randomBytes(3).toString('hex').toUpperCase();
    // Clave con la regla del manual y fácil de buscar en las respuestas
    const clave = `Zq9!${crypto.randomBytes(6).toString('hex')}X`;
    const { rows } = await pool.query(
        `INSERT INTO hoteles (nombre, rfc, pui_clave, es_prueba) VALUES ($1, $2, $3, $4) RETURNING id, nombre, rfc, pui_clave`,
        [`HOTEL AUTH ${sufijo}`, `TSU${id}${sufijo}`, clave, prueba]
    );
    const h = rows[0];
    h.recepcion = firmarTokenStaff({ id: 0, email: `r@${h.id}`, nombre: 'Recepción Prueba', rol: 'recepcionista', hotel_id: h.id });
    h.gerente = firmarTokenStaff({ id: 0, email: `g@${h.id}`, nombre: 'Gerencia Prueba', rol: 'gerente', hotel_id: h.id });
    return h;
}

async function pedir(metodo, ruta, { token, clave, body } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (clave) headers['x-hotel-key'] = clave;
    const res = await fetch(`${BASE_URL}${ruta}`, { method: metodo, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, texto: await res.text() };
}

// Todas las rutas del staff (método, ruta, ¿legado: aceptaba solo x-hotel-key antes de la 4d?)
const RUTAS = (idCheckIn) => [
    ['GET', '/check-ins', true], ['GET', '/check-ins/resumen', true], ['GET', '/check-ins/export', true],
    ['GET', '/check-ins/curp-activa?curp=ZZAU800101HDFRRN05', false],
    ['GET', '/huespedes/buscar?curp=ZZAU800101HDFRRN05', true], ['GET', '/huespedes/buscar-por-nombre?nombre=zz', true],
    ['GET', '/reportes-activos', true], ['GET', '/reportes-historial', true], ['GET', '/reportes/pdf', true],
    ['GET', '/historial', false], ['GET', '/historial/exportar?formato=csv', false], ['GET', `/historial/${idCheckIn}`, false],
    ['GET', '/alertas', false], ['GET', '/alertas/contador', false], ['GET', '/panel', false], ['GET', '/configuracion', false],
    ['GET', '/hoteles/config', false], ['GET', '/hoteles/funciones', false], ['GET', '/auth/me', false],
    ['POST', '/check-ins', true], ['POST', `/check-ins/${idCheckIn}/editar`, false], ['POST', '/ocr/ine', false],
    ['POST', '/push/suscribir', false], ['POST', '/push/desuscribir', false],
];

(async () => {
    const hoteles = [];
    try {
        const A = await crearHotel('A'); hoteles.push(A);
        const B = await crearHotel('B'); hoteles.push(B);
        const R = await crearHotel('R', { prueba: false }); hoteles.push(R); // para POST /login de la PUI
        const { rows: [ci] } = await withHotelContext(A.id, (c) => c.query(
            `INSERT INTO check_ins (hotel_id, curp, nombre, primer_apellido, numero_habitacion, estado_pui, encolado_pui, registrado_por)
             VALUES ($1, 'ZZAU800101HDFRRN05', 'AUTH', 'PRUEBA', '101', 'sin_reporte', TRUE, 'Ana Prueba') RETURNING id`, [A.id]));
        const rutas = RUTAS(ci.id);

        console.log('\n── Sin sesión → 401 en todas las rutas del staff');
        for (const [m, r] of rutas) {
            const x = await pedir(m, r);
            caso(`${m} ${r} sin nada → 401`, x.status === 401, String(x.status));
        }

        console.log(`\n── Solo x-hotel-key (ACEPTAR_HOTEL_KEY=${ACEPTA_CLAVE ? 'true' : 'false'})`);
        for (const [m, r, legado] of rutas) {
            const x = await pedir(m, r, { clave: A.pui_clave, body: m === 'POST' ? {} : undefined });
            const esperado = ACEPTA_CLAVE && legado ? 'pasa' : 401;
            const ok = esperado === 401 ? x.status === 401 : x.status !== 401 && x.status !== 403;
            caso(`${m} ${r} solo con la clave → ${esperado === 401 ? '401' : 'pasa (temporal)'}`, ok, String(x.status));
        }
        const conAmbas = await pedir('GET', '/historial', { token: A.gerente, clave: A.pui_clave });
        caso(`sesión + x-hotel-key → ${ACEPTA_CLAVE ? '200 (se cuenta)' : '401'}`, conAmbas.status === (ACEPTA_CLAVE ? 200 : 401), String(conAmbas.status));

        console.log('\n── Tokens separados');
        const pui = firmarTokenPui({ id: A.id, rfc: A.rfc });
        for (const [m, r] of rutas) {
            const x = await pedir(m, r, { token: pui });
            caso(`token de la PUI en ${m} ${r} → 401`, x.status === 401, String(x.status));
        }
        const staffEnPui = await pedir('POST', '/activar-reporte-prueba', { token: A.gerente, body: {} });
        caso('token de staff en /activar-reporte-prueba → 401', staffEnPui.status === 401, String(staffEnPui.status));
        const staffEnDesactivar = await pedir('POST', '/desactivar-reporte', { token: A.recepcion, body: { id: 'x'.repeat(40) } });
        caso('token de staff en /desactivar-reporte → 401', staffEnDesactivar.status === 401, String(staffEnDesactivar.status));
        // Mismo contenido, firmado con el secreto del otro tipo, o con la audiencia del otro tipo
        const cruzado1 = jwt.sign({ sub: 0, rol: 'gerente', hotel_id: A.id }, process.env.JWT_SECRET_PUI, { issuer: 'clavepui', audience: 'clavepui-staff', expiresIn: '5m' });
        caso('payload de staff firmado con el secreto de la PUI → 401', (await pedir('GET', '/historial', { token: cruzado1 })).status === 401);
        const cruzado2 = jwt.sign({ sub: 'pui-gobierno', hotel_id: A.id }, process.env.JWT_SECRET_STAFF, { issuer: 'clavepui', audience: 'pui-webhook', expiresIn: '5m' });
        caso('token "de la PUI" firmado con el secreto del staff → 401 en la PUI', (await pedir('POST', '/activar-reporte-prueba', { token: cruzado2, body: {} })).status === 401);
        const sinAud = jwt.sign({ sub: 0, rol: 'gerente', hotel_id: A.id }, process.env.JWT_SECRET_STAFF, { expiresIn: '5m' });
        caso('token de staff sin audiencia ni emisor → 401', (await pedir('GET', '/historial', { token: sinAud })).status === 401);
        const vencido = jwt.sign({ sub: 0, rol: 'gerente', hotel_id: A.id, exp: Math.floor(Date.now() / 1000) - 10 }, process.env.JWT_SECRET_STAFF, { issuer: 'clavepui', audience: 'clavepui-staff' });
        caso('token de staff vencido → 401', (await pedir('GET', '/historial', { token: vencido })).status === 401);
        const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ rol: 'gerente', hotel_id: A.id, iss: 'clavepui', aud: 'clavepui-staff' })).toString('base64url')}.`;
        caso('token sin firma (alg none) → 401', (await pedir('GET', '/historial', { token: none })).status === 401);

        console.log('\n── POST /login de la PUI (Manual Técnico 8.1)');
        let x = await pedir('POST', '/login', { body: { usuario: 'PUI', clave: R.pui_clave } });
        const tokenLogin = JSON.parse(x.texto).token;
        const dec = jwt.decode(tokenLogin);
        caso('200 con { token } y vigencia de 1 h', x.status === 200 && Object.keys(JSON.parse(x.texto)).join() === 'token' && dec.exp - dec.iat === 3600, x.texto.slice(0, 40));
        caso('el token es de la PUI (aud pui-webhook, sub pui-gobierno)', dec.aud === 'pui-webhook' && dec.sub === 'pui-gobierno' && dec.hotel_id === R.id);
        x = await pedir('POST', '/activar-reporte-prueba', { token: tokenLogin, body: {} });
        caso('ese token entra a /activar-reporte-prueba', x.status !== 401 && x.status !== 403, String(x.status));
        x = await pedir('GET', '/historial', { token: tokenLogin });
        caso('y no entra a rutas del staff (401)', x.status === 401);
        x = await pedir('POST', '/login', { body: { usuario: 'PUI', clave: 'Clave!Equivocada99' } });
        caso('clave incorrecta → 401', x.status === 401);

        console.log('\n── Sesión de otro hotel');
        x = await pedir('GET', `/historial/${ci.id}`, { token: B.gerente });
        caso('B no ve el detalle de un check-in de A (404)', x.status === 404, String(x.status));
        x = await pedir('POST', `/check-ins/${ci.id}/editar`, { token: B.recepcion, body: { numero_habitacion: '999' } });
        caso('B no edita un check-in de A (404)', x.status === 404, String(x.status));
        x = await pedir('GET', '/historial', { token: B.gerente, clave: ACEPTA_CLAVE ? A.pui_clave : undefined });
        caso('la x-hotel-key de A no cambia el hotel de la sesión de B', x.status === 200 && !x.texto.includes('AUTH'), x.texto.slice(0, 60));
        const tokenHotelInexistente = firmarTokenStaff({ id: 0, email: 'x@x', nombre: 'X', rol: 'gerente', hotel_id: 999999 });
        caso('sesión de un hotel inexistente o inactivo → 401', (await pedir('GET', '/historial', { token: tokenHotelInexistente })).status === 401);

        console.log('\n── Matriz de permisos (servidor)');
        const MATRIZ = [
            // ruta, recepción, gerencia
            ['GET', `/check-ins?fecha=${hoy()}`, 200, 200], ['GET', `/check-ins?fecha=${ayer()}`, 403, 200],
            ['GET', `/check-ins?fecha_inicio=${ayer()}&fecha_fin=${hoy()}`, 403, 200],
            ['GET', '/check-ins/resumen', 200, 200], ['GET', `/check-ins/resumen?fecha_inicio=${ayer()}`, 403, 200],
            ['GET', `/check-ins/export?fecha_inicio=${hoy()}&fecha_fin=${hoy()}`, 200, 200], ['GET', `/check-ins/export?fecha_inicio=${ayer()}`, 403, 200],
            ['GET', `/reportes/pdf?fecha_inicio=${hoy()}&fecha_fin=${hoy()}`, 200, 200], ['GET', `/reportes/pdf?fecha_inicio=${ayer()}`, 403, 200],
            ['GET', '/historial', 200, 200], ['GET', `/historial?desde=${ayer()}&hasta=${hoy()}`, 403, 200],
            ['GET', `/historial/exportar?formato=csv&desde=${ayer()}`, 403, 200], ['GET', `/historial/${ci.id}`, 200, 200],
            ['GET', '/alertas', 200, 200], ['GET', '/alertas/contador', 200, 200],
            ['GET', '/panel', 403, 200], ['GET', '/configuracion', 403, 200], ['GET', '/hoteles/config', 403, 200],
            ['POST', '/push/suscribir', 403, 400], ['POST', '/push/desuscribir', 403, 400],
            ['GET', '/hoteles/funciones', 200, 200], ['GET', '/reportes-activos', 200, 200], ['GET', '/reportes-historial', 200, 200],
            ['GET', '/huespedes/buscar-por-nombre?nombre=auth', 200, 200], ['GET', '/check-ins/curp-activa?curp=ZZAU800101HDFRRN05', 200, 200],
        ];
        for (const [m, r, rec, ger] of MATRIZ) {
            const xr = await pedir(m, r, { token: A.recepcion, body: m === 'POST' ? {} : undefined });
            const xg = await pedir(m, r, { token: A.gerente, body: m === 'POST' ? {} : undefined });
            caso(`${m} ${r}: recepción ${rec}, gerencia ${ger}`, xr.status === rec && xg.status === ger, `${xr.status}/${xg.status}`);
        }
        const edicion = await pedir('POST', `/check-ins/${ci.id}/editar`, { token: A.recepcion, body: { numero_habitacion: '102' } });
        caso('editar un check-in de hoy: recepción sí (200)', edicion.status === 200, String(edicion.status));
        const flags = await pedir('POST', `/admin/hoteles/${A.id}/funciones`, { token: A.gerente, body: { checkin_v2: true } });
        caso('activar flags: ni Gerencia (solo x-admin-token) → 401', flags.status === 401, String(flags.status));
        if (ACEPTA_CLAVE) {
            const legado = await pedir('GET', `/check-ins?fecha=${ayer()}`, { clave: A.pui_clave });
            caso('solo con x-hotel-key (sin rol) cuenta como Recepción: ayer → 403', legado.status === 403, String(legado.status));
        }

        console.log('\n── registrado_por sale de la sesión');
        x = await pedir('POST', '/check-ins', { token: A.recepcion, body: { curp: 'ZZAU800101HDFRRN05', registrado_por: 'Otra Persona', numero_habitacion: '103' } });
        const idNuevo = JSON.parse(x.texto).checkin?.id;
        const { rows: [guardado] } = await withHotelContext(A.id, (c) => c.query(`SELECT registrado_por FROM check_ins WHERE id = $1`, [idNuevo]));
        caso('POST /check-ins guarda el nombre del token, no el del cuerpo', x.status === 201 && guardado?.registrado_por === 'Recepción Prueba', guardado?.registrado_por);

        console.log('\n── La pui_clave no sale en ninguna respuesta del staff');
        const usuario = `auth.${A.id}@local.test`;
        const contrasena = crypto.randomBytes(12).toString('base64');
        await withAdminContext((c) => c.query(
            `INSERT INTO usuarios (hotel_id, nombre, email, password_hash, rol) VALUES ($1, 'Gerencia Auth', $2, $3, 'gerente')`,
            [A.id, usuario, bcrypt.hashSync(contrasena, 4)]));
        const login = await pedir('POST', '/auth/login', { body: { email: usuario, password: contrasena } });
        const datosLogin = JSON.parse(login.texto);
        caso('POST /auth/login: 200 sin pui_clave', login.status === 200 && !login.texto.includes(A.pui_clave) && !/pui_clave/.test(login.texto)
            && JSON.stringify(Object.keys(datosLogin.hotel).sort()) === '["checkin_v2","id","nombre","rfc"]', JSON.stringify(datosLogin.hotel));
        caso('POST /auth/login: hotel.checkin_v2 es el flag de la BD (false por defecto)', datosLogin.hotel.checkin_v2 === false);
        await pool.query(`UPDATE hoteles SET checkin_v2 = TRUE WHERE id = $1`, [A.id]);
        const loginV2 = JSON.parse((await pedir('POST', '/auth/login', { body: { email: usuario, password: contrasena } })).texto);
        caso('POST /auth/login: con el flag activo, hotel.checkin_v2 = true', loginV2.hotel?.checkin_v2 === true);
        await pool.query(`UPDATE hoteles SET checkin_v2 = FALSE WHERE id = $1`, [A.id]);
        caso('el token del login es de staff (aud clavepui-staff)', jwt.decode(datosLogin.token).aud === 'clavepui-staff');
        caso('el token del login entra a rutas del staff', (await pedir('GET', '/historial', { token: datosLogin.token })).status === 200);
        let fugas = 0;
        for (const [m, r] of rutas) {
            const y = await pedir(m, r, { token: A.gerente, body: m === 'POST' ? {} : undefined });
            if (y.texto.includes(A.pui_clave) || y.texto.includes(A.pui_clave.slice(-6)) || /ultimos4/.test(y.texto)) fugas++;
        }
        caso(`ninguna de las ${rutas.length} rutas del staff devuelve la clave ni parte de ella`, fugas === 0, `${fugas} con fuga`);

        if (ACEPTA_CLAVE && process.env.ADMIN_TOKEN) {
            console.log('\n── Conteo de x-hotel-key (paso a)');
            const u = await fetch(`${BASE_URL}/admin/uso-hotel-key`, { headers: { 'x-admin-token': process.env.ADMIN_TOKEN } });
            const uso = await u.json();
            const deA = uso.por_ruta.filter((f) => f.hotel_id === A.id);
            caso('GET /admin/uso-hotel-key cuenta por ruta, hotel y sesión, sin la clave', u.status === 200 && deA.length > 0
                && deA.some((f) => f.con_sesion) && deA.some((f) => !f.con_sesion) && !JSON.stringify(uso).includes(A.pui_clave), JSON.stringify(deA.slice(0, 2)));
            caso('sin x-admin-token → 401', (await fetch(`${BASE_URL}/admin/uso-hotel-key`)).status === 401);
        }

        console.log('\n── Rotación de la pui_clave (solo el generador)');
        const muestras = Array.from({ length: 2000 }, generarClave);
        caso('2000 claves cumplen la regla del manual (16-20, mayúscula, número, especial permitido)', muestras.every((c) => REGLA_MANUAL.test(c) && c.length === 20));
        caso('todas distintas', new Set(muestras).size === muestras.length);
    } catch (err) {
        fallas++;
        console.error('ERROR', err);
    } finally {
        const ids = hoteles.map((h) => h.id);
        await withAdminContext(async (c) => {
            for (const t of ['check_ins_ediciones', 'pui_notificaciones', 'check_ins', 'huespedes_frecuentes', 'reportes_activos', 'usuarios']) {
                await c.query(`DELETE FROM ${t} WHERE hotel_id = ANY($1)`, [ids]);
            }
        }).catch((e) => console.error('limpieza', e.message));
        await pool.query('DELETE FROM hoteles WHERE id = ANY($1)', [ids]).catch((e) => console.error('limpieza', e.message));
        console.log(`\n${fallas === 0 ? 'Todas las pruebas pasaron.' : `${fallas} prueba(s) fallaron.`}`);
        process.exit(fallas === 0 ? 0 : 1);
    }
})();
