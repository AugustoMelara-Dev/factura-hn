/**
 * Coherencia de las notas de crédito (06) y débito (07) con el documento que modifican.
 * Reglamento Art. 4 num. 31-32 (definiciones), Art. 6 (Comprobantes Fiscales), Arts. 26 y 28 (requisitos al
 * emitir), Art. 41 (anulación).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  AlmacenFiscalMemoria,
  anular,
  crearFacturador,
  emitir,
  registrarAutorizacion,
  validarEntrada,
  type AlmacenFiscal,
  type AutorizacionCAI,
  type DocumentoEntrada,
  type DocumentoFiscal,
  type Emisor,
} from '../src';

const EMISOR: Emisor = {
  rtn: '99990000000001', razonSocial: 'Ferretería Ejemplo', nombreComercial: 'Ferretería Ejemplo',
  direccionCasaMatriz: 'Ciudad Ejemplo', direccionEstablecimiento: 'Ciudad Ejemplo', telefono: '0000-0001', correo: 'f@ejemplo.example',
};
const CLIENTE = { nombre: 'Constructora Pérez', rtn: '99990000000002' };
const aut = (tipo: AutorizacionCAI['tipoDocumento'], cai: string): AutorizacionCAI => ({
  cai, tipoDocumento: tipo, establecimiento: '000', puntoEmision: '001',
  rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: '2027-06-30',
});
const caja = { establecimiento: '000', puntoEmision: '001' };
const nota = (original: Pick<DocumentoFiscal, 'cai' | 'numero' | 'fechaEmision'>, extra: Partial<DocumentoEntrada> = {}): DocumentoEntrada => ({
  tipoDocumento: '06',
  emisor: EMISOR,
  cliente: CLIENTE,
  referencia: { cai: original.cai, numero: original.numero, fecha: original.fechaEmision },
  motivo: 'Devolución de mercadería',
  lineas: [{ descripcion: 'Clavos', cantidad: 1, precioUnitario: '50' }],
  ...extra,
});

describe('validaciones puras (sin almacén)', () => {
  const AUT_NC = aut('06', 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-06');
  const ref = { cai: 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-0F', numero: '000-001-01-00000001', fechaEmision: '2026-11-18' };

  it('Art. 4 num. 32 + Art. 6: la Nota de Crédito solo se aplica a un Comprobante Fiscal', () => {
    const sobreNota = nota({ ...ref, numero: '000-001-07-00000001' });
    expect(validarEntrada(sobreNota, AUT_NC).errores.map((p) => p.codigo)).toEqual(['REFERENCIA_TIPO']);
    const sobreGuia = nota({ ...ref, numero: '000-001-08-00000001' });
    expect(validarEntrada(sobreGuia, AUT_NC).errores.map((p) => p.codigo)).toEqual(['REFERENCIA_TIPO']);
    // Comprobantes Fiscales del Art. 6: factura, boleta de compra, ticket, etc.
    for (const tt of ['01', '09', '11']) {
      expect(validarEntrada(nota({ ...ref, numero: `000-001-${tt}-00000001` }), AUT_NC).ok).toBe(true);
    }
  });

  it('Art. 28 num. 3 b: la Nota de Débito puede aplicarse a «el Comprobante Fiscal o el documento»', () => {
    const nd = nota({ ...ref, numero: '000-001-06-00000001' }, { tipoDocumento: '07' });
    expect(validarEntrada(nd, aut('07', 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-07')).ok).toBe(true);
  });

  it('Arts. 26 y 28 num. 3 c: el documento referido no puede tener fecha posterior a la nota', () => {
    const v = validarEntrada(nota({ ...ref, fechaEmision: '2026-11-19' }), AUT_NC);
    expect(v.errores.map((p) => p.codigo)).toEqual(['REFERENCIA_FECHA_POSTERIOR']);
    expect(validarEntrada(nota({ ...ref, fechaEmision: '2026-11-18' }), AUT_NC).ok).toBe(true);
  });
});

describe('contra el almacén, dentro de emitir', () => {
  let almacen: AlmacenFiscalMemoria;
  let factura: DocumentoFiscal;
  beforeEach(async () => {
    almacen = new AlmacenFiscalMemoria();
    await registrarAutorizacion(almacen, aut('01', 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-0F'));
    await registrarAutorizacion(almacen, aut('06', 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-06'));
    await registrarAutorizacion(almacen, aut('07', 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-07'));
    factura = await emitir({ emisor: EMISOR, cliente: CLIENTE, lineas: [{ descripcion: 'Clavos', cantidad: 2, precioUnitario: '50' }] }, { almacen, ...caja });
  });
  const codigoAlEmitir = async (e: DocumentoEntrada) => {
    try {
      await emitir(e, { almacen, ...caja });
      return 'OK';
    } catch (err) {
      return (err as { errores: { codigo: string }[] }).errores.map((p) => p.codigo).join(',');
    }
  };

  it('nota coherente: se emite sin avisos', async () => {
    const nc = await emitir(nota(factura), { almacen, ...caja });
    expect(nc.numero).toBe('000-001-06-00000001');
    expect(nc.advertencias).toEqual([]);
  });

  it('acepta el número de referencia sin guiones', async () => {
    const nc = await emitir(nota({ ...factura, numero: factura.numero.replace(/-/g, '') }), { almacen, ...caja });
    expect(nc.advertencias).toEqual([]);
  });

  it('Art. 41: no se aplica una nota a un documento ANULADO', async () => {
    await anular(factura.numero, { almacen, motivo: 'Error' });
    expect(await codigoAlEmitir(nota(factura))).toBe('REFERENCIA_ANULADA');
  });

  it('Arts. 26 y 28 num. 3: CAI y fecha de la referencia deben ser los del original', async () => {
    expect(await codigoAlEmitir(nota({ ...factura, cai: 'EEEEEE-D4E5F6-A1B2C3-D4E5F6-A1B2C3-EE' }))).toBe('REFERENCIA_CAI_NO_COINCIDE');
    expect(await codigoAlEmitir(nota({ ...factura, fechaEmision: '2026-11-17' }))).toBe('REFERENCIA_FECHA_NO_COINCIDE');
  });

  it('Arts. 26 y 28 num. 1-2: el adquirente de la nota es el del original (mismo RTN)', async () => {
    const otro = nota(factura, { cliente: { nombre: 'Otro', rtn: '99990000000004' } });
    expect(await codigoAlEmitir(otro)).toBe('REFERENCIA_RTN_NO_COINCIDE');
  });

  it('compara y hereda el RTN alternativo de un original guardado antes de canonicalizarlo', async () => {
    const anterior: DocumentoFiscal = {
      ...factura,
      numero: '000-001-01-00000002',
      correlativo: 2,
      cliente: {
        nombre: CLIENTE.nombre,
        nombreImpreso: CLIENTE.nombre,
        identificacion: { tipo: 'RTN', numero: '9999-0000-000002' },
      },
    };
    await almacen.transaccion((tx) => tx.guardarDocumento(anterior));
    const otro = nota(anterior, { cliente: { nombre: 'Otro', identificacion: { tipo: 'RTN', numero: '9999-0000-000004' } } });
    expect(await codigoAlEmitir(otro)).toBe('REFERENCIA_RTN_NO_COINCIDE');
    const cliente = { nombre: CLIENTE.nombre, identificacion: anterior.cliente.identificacion! };
    const directa = await emitir(nota(anterior, { cliente }), { almacen, ...caja });
    expect(directa.cliente.rtn).toBe(CLIENTE.rtn);
    expect(directa.advertencias).toEqual([]);
    const f = crearFacturador({ almacen, emisor: EMISOR, ...caja });
    const heredada = await f.notaDebito({ original: anterior.numero, motivo: 'Flete', lineas: nota(anterior).lineas });
    expect(heredada.cliente.rtn).toBe(CLIENTE.rtn);
    expect(heredada.advertencias).toEqual([]);
  });

  it('un número de una autorización de este sistema que no se ha emitido: REFERENCIA_NO_EXISTE', async () => {
    expect(await codigoAlEmitir(nota({ ...factura, numero: '000-001-01-00000050' }))).toBe('REFERENCIA_NO_EXISTE');
  });

  it('original fuera del almacén (talonario de imprenta u otro sistema): se emite con AVISO_ORIGINAL_EXTERNO', async () => {
    const nc = await emitir(nota({ cai: 'FFFFFF-D4E5F6-A1B2C3-D4E5F6-A1B2C3-99', numero: '000-002-01-00000010', fechaEmision: '2026-10-01' }), { almacen, ...caja });
    expect(nc.advertencias.map((p) => p.codigo)).toEqual(['AVISO_ORIGINAL_EXTERNO']);
    expect(nc.referencia).toEqual({ cai: 'FFFFFF-D4E5F6-A1B2C3-D4E5F6-A1B2C3-99', numero: '000-002-01-00000010', fecha: '2026-10-01' });
  });

  it('rechaza un CAI ficticio externo en notas reales de ambos tipos sin consumir números', async () => {
    const externo = { cai: ' demo00-no-valido-externo ', numero: '000-002-01-00000010', fechaEmision: '2026-10-01' };
    for (const tipoDocumento of ['06', '07'] as const) {
      const ficticia = nota(externo, { tipoDocumento });
      expect(await codigoAlEmitir(ficticia)).toBe('REFERENCIA_MODO_MEZCLADO');
      const valida = nota({ ...externo, cai: 'CAI-DEL-TALONARIO' }, { tipoDocumento });
      const doc = await emitir(valida, { almacen, ...caja });
      expect(doc.correlativo).toBe(1);
      expect(doc.advertencias.map((p) => p.codigo)).toEqual(['AVISO_ORIGINAL_EXTERNO']);
    }
  });

  it('una nota externa no se atribuye a un documento local posterior de igual número y otro CAI', async () => {
    const externa = { ...factura, cai: 'OTRO-CAI', numero: '000-002-01-00000001' };
    await emitir(nota(externa), { almacen, ...caja });
    const cajaLocal = { ...caja, puntoEmision: '002' };
    await registrarAutorizacion(almacen, { ...aut('01', 'CAI-LOCAL'), ...cajaLocal });
    const local = await emitir({ emisor: EMISOR, cliente: CLIENTE, lineas: nota(externa).lineas }, { almacen, ...cajaLocal });
    expect(local.numero).toBe(externa.numero);
    const credito = await emitir(nota(local), { almacen, ...caja });
    await anular(credito.numero, { almacen, motivo: 'Error en la nota local' });
    await expect(anular(local.numero, { almacen, motivo: 'Error en la factura local' })).resolves.toMatchObject({ estado: 'ANULADO' });
  });

  it('original emitido antes de la migración (ultimoEmitidoAntes): aviso; la serie continúa después', async () => {
    const migrado = new AlmacenFiscalMemoria();
    await registrarAutorizacion(migrado, { ...aut('01', 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-0F'), ultimoEmitidoAntes: 40 });
    await registrarAutorizacion(migrado, aut('06', 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-06'));
    const f = await emitir({ emisor: EMISOR, cliente: CLIENTE, lineas: [{ descripcion: 'x', cantidad: 1, precioUnitario: '1' }] }, { almacen: migrado, ...caja });
    expect(f.correlativo).toBe(41);
    const previa = { cai: 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-0F', numero: '000-001-01-00000012', fechaEmision: '2026-09-30' };
    const nc = await emitir(nota(previa), { almacen: migrado, ...caja });
    expect(nc.advertencias.map((p) => p.codigo)).toEqual(['AVISO_ORIGINAL_EXTERNO']);
    await expect(emitir(nota({ ...previa, cai: 'OTRO-CAI' }), { almacen: migrado, ...caja }))
      .rejects.toMatchObject({ errores: [{ codigo: 'REFERENCIA_CAI_NO_COINCIDE' }] });
    // Un número de la misma autorización aún no consumido no puede existir.
    const futuro = { ...previa, numero: '000-001-01-00000060' };
    await expect(emitir(nota(futuro), { almacen: migrado, ...caja })).rejects.toMatchObject({ errores: [{ codigo: 'REFERENCIA_NO_EXISTE' }] });
  });

  it('ultimoEmitidoAntes fuera del rango se rechaza al registrar', async () => {
    await expect(registrarAutorizacion(new AlmacenFiscalMemoria(), { ...aut('01', 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-0F'), ultimoEmitidoAntes: 101 }))
      .rejects.toMatchObject({ errores: [{ codigo: 'ULTIMO_EMITIDO_ANTES' }] });
  });

  it('original sin RTN: aviso para verificar que es el mismo cliente', async () => {
    const cf = await emitir({ emisor: EMISOR, lineas: [{ descripcion: 'Clavos', cantidad: 1, precioUnitario: '50' }] }, { almacen, ...caja });
    const nc = await emitir(nota(cf), { almacen, ...caja });
    expect(nc.advertencias.map((p) => p.codigo)).toEqual(['AVISO_ORIGINAL_SIN_RTN']);
  });

  it('un rechazo no consume número de la serie de notas', async () => {
    await codigoAlEmitir(nota({ ...factura, cai: 'EEEEEE-D4E5F6-A1B2C3-D4E5F6-A1B2C3-EE' }));
    expect((await emitir(nota(factura), { almacen, ...caja })).correlativo).toBe(1);
  });

  it('proyecta los campos fiscales y no conserva metadatos del integrador', async () => {
    const datoInterno = { origen: 'prueba unitaria' };
    const entrada = nota(factura);
    const identificacion = { tipo: 'PASAPORTE' as const, numero: 'A123', datoInterno };
    const emisor = { ...EMISOR, datoInterno };
    const cliente = { ...CLIENTE, identificacion, datoInterno };
    const lineas = entrada.lineas.map((linea) => ({ ...linea, datoInterno }));
    const exoneracion = { registroSAG: 'SAG-001', datoInterno };
    const referencia = { ...entrada.referencia!, datoInterno };
    const doc = await emitir({ ...entrada, emisor, cliente, lineas, exoneracion, referencia }, { almacen, ...caja });
    expect(doc.cliente.identificacion).toEqual({ tipo: 'PASAPORTE', numero: 'A123' });
    expect(doc.exoneracion).toEqual({ registroSAG: 'SAG-001' });
    for (const datos of [doc.emisor, doc.cliente, doc.lineas[0], doc.referencia]) {
      expect(datos).not.toHaveProperty('datoInterno');
    }
    expect(Object.isFrozen(datoInterno)).toBe(false);
  });

  it('rechaza una magnitud no representable sin persistir ni consumir correlativo', async () => {
    const invalida = nota(factura, {
      lineas: [{ descripcion: 'Ajuste', cantidad: '9007199254740992', precioUnitario: '0' }],
    });
    await expect(emitir(invalida, { almacen, ...caja }))
      .rejects.toMatchObject({ errores: [{ codigo: 'MONTO_FUERA_DE_RANGO', campo: 'lineas[0].cantidad' }] });
    expect(await almacen.transaccion((tx) => tx.documentos({ tipoDocumento: '06' }))).toEqual([]);
    expect((await emitir(nota(factura), { almacen, ...caja })).correlativo).toBe(1);
  });

  it('valida el tipo antes de bloquear y bloquea también el original ausente antes de leerlo', async () => {
    const pasos: string[] = [];
    const observado: AlmacenFiscal = {
      transaccion: (fn) => almacen.transaccion((tx) => fn({
        ...tx,
        bloquearSerie: (id) => { pasos.push(`bloqueo:${id}`); return tx.bloquearSerie(id); },
        buscarDocumento: (numero) => { pasos.push(`lectura:${numero}`); return tx.buscarDocumento(numero); },
      })),
    };
    const config = { almacen: observado, ...caja };
    await expect(emitir(nota({ ...factura, numero: '000-001-07-00000001' }), config))
      .rejects.toMatchObject({ errores: [{ codigo: 'REFERENCIA_TIPO' }] });
    expect(pasos).toEqual([]);
    const externo = '000-002-09-00000001';
    await emitir(nota({ ...factura, numero: externo }), config);
    expect(pasos).toEqual(['bloqueo:000-001-06', 'bloqueo:000-002-09', `lectura:${externo}`]);
  });

  it('la fachada bloquea las series de débito en el mismo orden en ambos sentidos', async () => {
    const otraCaja = { ...caja, puntoEmision: '002' };
    await registrarAutorizacion(almacen, { ...aut('07', 'CAI-07-002'), ...otraCaja });
    const inicial = nota(factura, { tipoDocumento: '07' });
    const debitoA = await emitir(inicial, { almacen, ...caja });
    const debitoB = await emitir(inicial, { almacen, ...otraCaja });
    const pasos: string[] = [];
    const observado: AlmacenFiscal = {
      transaccion: (fn) => almacen.transaccion((tx) => fn({
        ...tx,
        bloquearSerie: (id) => { pasos.push(`bloqueo:${id}`); return tx.bloquearSerie(id); },
        buscarDocumento: (numero) => { pasos.push(`lectura:${numero}`); return tx.buscarDocumento(numero); },
      })),
    };
    const a = crearFacturador({ almacen: observado, emisor: EMISOR, ...caja });
    const b = crearFacturador({ almacen: observado, emisor: EMISOR, ...otraCaja });
    const ajuste = { motivo: 'Flete', lineas: inicial.lineas };
    await a.notaDebito({ ...ajuste, original: debitoB.numero });
    await b.notaDebito({ ...ajuste, original: debitoA.numero });
    expect(pasos).toEqual([
      'bloqueo:000-001-07', 'bloqueo:000-002-07', `lectura:${debitoB.numero}`,
      'bloqueo:000-001-07', 'bloqueo:000-002-07', `lectura:${debitoA.numero}`,
    ]);
  });
});
