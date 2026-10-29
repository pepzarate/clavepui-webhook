/**
 * Rota la pui_clave de UN hotel (tarea 4d: preparado, NO ejecutado).
 *
 * La pui_clave es la contraseña con la que la PUI entra a nuestro POST /login
 * (Manual Técnico 8.1: usuario fijo "PUI" + clave de 16 a 20 caracteres con
 * al menos una mayúscula, un número y un especial de ! @ # $ % ^ & * ( ) - _ . +).
 * El gobierno la tiene registrada en el folio del hotel ("Credenciales para
 * autenticación en los endpoints de la institución", Guía de Inscripción,
 * paso 11): si se cambia aquí y no allá, la PUI recibe 401 y deja de poder
 * mandar reportes. Leer el plan de rotación en CLAUDE.md antes de usarlo.
 *
 * Seguridad:
 *   - La clave nueva se muestra UNA vez en la terminal y no se guarda en
 *     ningún archivo ni log. Si la salida no es una terminal interactiva
 *     (redirigida a un archivo o a un log), el script se niega a correr.
 *   - Pide escribir el RFC del hotel para confirmar.
 *   - Sin --confirmar solo dice qué haría.
 *
 * Local:       node src/scripts/rotar-pui-clave.js --hotel=<id> [--confirmar]
 * Producción:  railway run -- sh -c 'DATABASE_URL="$DATABASE_PUBLIC_URL" PGSSL=1 node src/scripts/rotar-pui-clave.js --hotel=<id> --confirmar'
 */
require('dotenv').config({ quiet: true });
const crypto = require('node:crypto');
const readline = require('node:readline/promises');
const { Client } = require('pg');

const LARGO = 20;
const MAYUSCULAS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const MINUSCULAS = 'abcdefghijkmnopqrstuvwxyz';
const DIGITOS = '23456789';
const ESPECIALES = '!@#$%^&*()-_.+'; // los que permite el manual, nada más
const TODOS = MAYUSCULAS + MINUSCULAS + DIGITOS + ESPECIALES;
const REGLA_MANUAL = /^(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*()\-_.+])[A-Za-z0-9!@#$%^&*()\-_.+]{16,20}$/;

const azar = (texto) => texto[crypto.randomInt(texto.length)];

/** Clave de 20 caracteres con la regla del manual (sin 0/O, 1/l/I para dictarla). */
function generarClave() {
    for (;;) {
        const c = [azar(MAYUSCULAS), azar(DIGITOS), azar(ESPECIALES)];
        while (c.length < LARGO) c.push(azar(TODOS));
        for (let i = c.length - 1; i > 0; i--) {
            const j = crypto.randomInt(i + 1);
            [c[i], c[j]] = [c[j], c[i]];
        }
        const clave = c.join('');
        if (REGLA_MANUAL.test(clave)) return clave;
    }
}

async function main() {
    const hotelId = Number.parseInt((process.argv.find((a) => a.startsWith('--hotel=')) || '').split('=')[1], 10);
    const confirmar = process.argv.includes('--confirmar');
    if (!Number.isInteger(hotelId)) throw new Error('Uso: node src/scripts/rotar-pui-clave.js --hotel=<id> [--confirmar]');
    if (!process.env.DATABASE_URL) throw new Error('Falta DATABASE_URL');

    const ssl = process.env.NODE_ENV === 'production' || process.env.PGSSL ? { rejectUnauthorized: false } : false;
    const db = new Client({ connectionString: process.env.DATABASE_URL, ssl });
    await db.connect();
    try {
        // hoteles no tiene RLS
        const r = await db.query(
            `SELECT id, nombre, rfc, es_prueba, (gov_pui_clave IS NOT NULL) AS enlazado FROM hoteles WHERE id = $1`,
            [hotelId]
        );
        const hotel = r.rows[0];
        if (!hotel) throw new Error(`No existe el hotel ${hotelId}`);
        console.log(`Hotel ${hotel.id}: ${hotel.nombre} (RFC ${hotel.rfc})${hotel.es_prueba ? ' — de prueba' : ''}`);
        if (hotel.enlazado) {
            console.log('AVISO: el hotel ya tiene gov_pui_clave (enlazado con la PUI). La clave nueva tiene que');
            console.log('quedar registrada en el portal de la PUI al mismo tiempo; si no, la PUI recibe 401.');
        }
        if (!confirmar) {
            console.log('Simulacro: no se generó ni se cambió nada. Agrega --confirmar para rotar.');
            return;
        }
        if (!process.stdout.isTTY || !process.stdin.isTTY) {
            throw new Error('La clave solo se muestra en una terminal interactiva (no redirijas la salida a un archivo ni a un log).');
        }

        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const rfc = (await rl.question(`Para confirmar, escribe el RFC del hotel (${hotel.rfc}): `)).trim().toUpperCase();
        rl.close();
        if (rfc !== hotel.rfc) throw new Error('El RFC no coincide: no se cambió nada.');

        const clave = generarClave();
        const u = await db.query(`UPDATE hoteles SET pui_clave = $2 WHERE id = $1`, [hotel.id, clave]);
        if (u.rowCount !== 1) throw new Error('No se actualizó el hotel');

        // Única vez que la clave aparece: directo a la terminal
        process.stdout.write('\nClave nueva (cópiala ahora al gestor de contraseñas; no se vuelve a mostrar):\n\n');
        process.stdout.write(`    ${clave}\n\n`);
        process.stdout.write('La clave anterior ya no sirve. Regístrala en el portal de la PUI (folio del hotel).\n');
        process.stdout.write('Al terminar, limpia la terminal (clear) y cierra la ventana.\n');
    } finally {
        await db.end();
    }
}

if (require.main === module) {
    main().catch((err) => {
        console.error('ERROR:', err.message);
        process.exit(1);
    });
}

module.exports = { generarClave, REGLA_MANUAL };
