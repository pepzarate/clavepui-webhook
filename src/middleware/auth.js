const jwt = require('jsonwebtoken');
const config = require('../config');
const { pool } = require('../db');
const { logger } = require('./logger');
const usoHotelKey = require('../services/usoHotelKey');

/**
 * Autenticación (tarea 4d). Dos tipos de token que nunca se cruzan:
 *
 *   PUI (POST /login, Manual Técnico 8.1): JWT_SECRET_PUI, aud 'pui-webhook',
 *     sub 'pui-gobierno'. Solo /activar-reporte, /activar-reporte-prueba y
 *     /desactivar-reporte (requireAuth).
 *   Staff (POST /auth/login): JWT_SECRET_STAFF, aud 'clavepui-staff'. Todas
 *     las rutas del staff (requireStaff). El hotel sale SIEMPRE del token,
 *     nunca de un encabezado del cliente.
 *
 * Cada verificación exige su secreto, su audiencia, el emisor y HS256: un
 * token de un tipo no valida en las rutas del otro aunque alguien configure
 * el mismo secreto en las dos variables por error.
 */
const EMISOR = 'clavepui';
const AUD_STAFF = 'clavepui-staff';
const AUD_PUI = 'pui-webhook';
const SUB_PUI = 'pui-gobierno';
const ALGORITMOS = ['HS256'];

function firmarTokenPui(hotel) {
    return jwt.sign(
        { sub: SUB_PUI, hotel_id: hotel.id, rfc: hotel.rfc },
        config.jwt.secretPui,
        { algorithm: 'HS256', issuer: EMISOR, audience: AUD_PUI, expiresIn: config.jwt.expirySeconds }
    );
}

/** usuario: { id, nombre, email, rol, hotel_id, hotel_nombre } */
function firmarTokenStaff(usuario) {
    return jwt.sign(
        {
            sub: usuario.id,
            email: usuario.email,
            nombre: usuario.nombre,
            rol: usuario.rol,
            hotel_id: usuario.hotel_id,
            hotel_nombre: usuario.hotel_nombre,
        },
        config.jwt.secretStaff,
        { algorithm: 'HS256', issuer: EMISOR, audience: AUD_STAFF, expiresIn: config.jwt.staffExpiry }
    );
}

function verificarTokenPui(token) {
    const d = jwt.verify(token, config.jwt.secretPui, { algorithms: ALGORITMOS, issuer: EMISOR, audience: AUD_PUI });
    if (d.sub !== SUB_PUI || !Number.isInteger(d.hotel_id)) throw new Error('No es un token de la PUI');
    return d;
}

function verificarTokenStaff(token) {
    const d = jwt.verify(token, config.jwt.secretStaff, { algorithms: ALGORITMOS, issuer: EMISOR, audience: AUD_STAFF });
    if (!['recepcionista', 'gerente'].includes(d.rol) || !Number.isInteger(d.hotel_id)) throw new Error('No es un token de staff');
    return d;
}

const bearer = (req) => {
    const h = req.headers['authorization'];
    return h?.startsWith('Bearer ') ? h.slice(7) : null;
};

/**
 * Endpoints que llama la PUI (Manual Técnico 8.1): valida firma, vigencia y
 * que el token sea de la PUI. Cualquier falla → 401 ("Falta o falla de
 * autenticación"); un token de staff no pasa ni por firma ni por audiencia.
 */
function requireAuth(req, res, next) {
    const token = bearer(req);
    if (!token) {
        logger.warn('Acceso sin token', { type: 'auth_failure', url: req.originalUrl, ip: req.ip });
        return res.status(401).json({ error: 'Token no proporcionado' });
    }
    try {
        req.puiAuth = verificarTokenPui(token);
        next();
    } catch (err) {
        logger.warn('Token inválido o expirado', { type: 'auth_failure', url: req.originalUrl, ip: req.ip, error: err.message });
        return res.status(401).json({ error: 'Token inválido o expirado' });
    }
}

const COLUMNAS_HOTEL = 'id, nombre, rfc, es_prueba';

/**
 * Rutas del staff. El hotel y el rol salen del JWT de sesión
 * (req.hotel, req.usuarioStaff).
 *
 * x-hotel-key, mientras ACEPTAR_HOTEL_KEY no sea 'false' (paso a):
 *   - con sesión: se ignora (el hotel es el del token) y solo se cuenta;
 *   - sin sesión: solo en las rutas `legado` (las que hasta la 4d no pedían
 *     sesión; las usan las páginas viejas en caché). req.usuarioStaff queda
 *     en null y las reglas por rol aplican como si fuera Recepción.
 * Con ACEPTAR_HOTEL_KEY=false (paso b): cualquier x-hotel-key → 401.
 */
function requireStaff({ legado = false } = {}) {
    return async (req, res, next) => {
        const token = bearer(req);
        const clave = req.headers['x-hotel-key'];
        const aceptarClave = config.aceptarHotelKey();

        if (clave && !aceptarClave) {
            return res.status(401).json({ error: 'La clave del hotel ya no se acepta; inicia sesión de nuevo' });
        }

        try {
            if (token) {
                let d;
                try {
                    d = verificarTokenStaff(token);
                } catch (err) {
                    return res.status(401).json({ error: 'Sesión inválida o expirada' });
                }
                const r = await pool.query(`SELECT ${COLUMNAS_HOTEL} FROM hoteles WHERE id = $1 AND activo = TRUE`, [d.hotel_id]);
                if (r.rowCount === 0) return res.status(401).json({ error: 'Hotel no autorizado' });
                // Con sesión, la x-hotel-key no decide nada (el hotel es el del
                // token): solo se cuenta. No se compara a propósito: una página
                // vieja en caché, tras iniciar sesión otra vez, manda
                // "undefined" porque el login ya no devuelve la clave.
                if (clave) usoHotelKey.registrar(req, d.hotel_id, true);
                req.hotel = r.rows[0];
                req.usuarioStaff = { id: d.sub, nombre: d.nombre, email: d.email, rol: d.rol, hotel_id: d.hotel_id };
                return next();
            }

            if (legado && clave) {
                const r = await pool.query(`SELECT ${COLUMNAS_HOTEL} FROM hoteles WHERE pui_clave = $1 AND activo = TRUE`, [clave]);
                if (r.rowCount === 0) return res.status(401).json({ error: 'Hotel no autorizado' });
                usoHotelKey.registrar(req, r.rows[0].id, false);
                req.hotel = r.rows[0];
                req.usuarioStaff = null;
                return next();
            }

            return res.status(401).json({ error: 'Inicia sesión para continuar' });
        } catch (err) {
            logger.error('Error autenticando al staff', { error: err.message });
            return res.status(500).json({ error: 'Error interno del servidor' });
        }
    };
}

/**
 * Solo Gerencia (tarea 7: Panel y Configuración). Va DESPUÉS de requireStaff:
 * Recepción, o una solicitud sin sesión, recibe 403.
 */
function soloGerente(req, res, next) {
    if (req.usuarioStaff?.rol !== 'gerente') {
        return res.status(403).json({ error: 'Solo la gerencia puede ver esta sección' });
    }
    next();
}

/** ¿La solicitud es de Gerencia? Sin sesión (x-hotel-key, paso a) no lo es. */
const esGerente = (req) => req.usuarioStaff?.rol === 'gerente';

module.exports = {
    requireAuth, requireStaff, soloGerente, esGerente,
    firmarTokenPui, firmarTokenStaff, verificarTokenStaff, verificarTokenPui,
};
