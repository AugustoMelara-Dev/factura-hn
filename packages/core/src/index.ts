/**
 * factura-hn — facturación para Honduras (Acuerdo 481-2017). Proyecto independiente, no afiliado al SAR.
 *
 * Flujo típico:
 *   await registrarAutorizacion(almacen, autorizacion);          // una vez por resolución del SAR
 *   const doc = await emitir(entrada, { almacen, establecimiento, puntoEmision });
 *   const html = renderizarHTML(doc);
 *   await anular(doc.numero, { almacen, motivo });                // Art. 41
 *
 * Solo hay un camino para emitir y uno para anular: `emitir` y `anular` sobre un `AlmacenFiscal`.
 * `crearFacturador` es una fachada sobre ellos que guarda la configuración del negocio; `factura-hn/demo` trae
 * un facturador de prueba listo para emitir.
 */
export * from './tipos';
export {
  aCentavos,
  deCentavos,
  redondear2,
  formatearMonto,
  formatearMoneda,
  parsearDecimal,
  redondearDecimal,
  dividirRedondeando,
  centavosATexto,
  escaladoATexto,
  textoSeguroCSV,
  ErrorMonto,
} from './dinero';
export type { Monto } from './dinero';
export { montoEnLetras, centavosEnLetras, enteroALetras } from './letras';
export {
  TIPOS_DOCUMENTO,
  CORRELATIVO_MAXIMO,
  formatearNumero,
  parsearNumero,
  esNumeroValido,
  numeroDesdeAutorizacion,
  formatearRango,
  perteneceAAutorizacion,
} from './numeracion';
export type { PartesNumero } from './numeracion';
export {
  esRTNValido,
  rtnDelCliente,
  esDNIValido,
  esCAIValido,
  formatearRTN,
  formatearDNI,
  limpiarIdentificador,
  normalizarCAI,
  PATRON_CAI,
  PATRON_CAI_BASICO,
} from './identificacion';
export {
  validarAutorizacion,
  estadoAutorizacion,
  fechaHonduras,
  horaHonduras,
  esFechaValida,
  diasEntre,
} from './autorizacion';
export type { EstadoAutorizacion } from './autorizacion';
export {
  calcularDocumento,
  calcularCentavos,
  impuestoArt9,
  baseDesdePrecioConISV,
  sugerirPrecioSinAjuste,
  advertenciasDeCalculo,
  validarLineas,
  TASAS_ISV,
  ESCALA_CANTIDAD,
  ESCALA_PRECIO,
  MONTO_MAXIMO_CENTAVOS,
  ErrorCalculo,
} from './calculo';
export type { OpcionesCalculo, TotalesCentavos } from './calculo';
export {
  validarEntrada,
  problemaDeOperador,
  problemasDeTexto,
  problemaDeTipo,
  TIPOS_NO_EMITIBLES_POR_SISTEMA,
  COMPROBANTES_FISCALES,
  ErrorValidacion,
  esErrorValidacion,
  validarEmisor,
  hoyHonduras,
  UMBRAL_CONSUMIDOR_FINAL,
  CONSUMIDOR_FINAL,
  DESTINO_EJEMPLARES,
} from './documento';
export { AlmacenFiscalMemoria, identificadorDe, identificadorDeNumero } from './almacen';
export type {
  AlmacenFiscal,
  TransaccionFiscal,
  EstadoSerie,
  FiltroDocumentos,
  PaginaDocumentos,
  EventoAuditoria,
  FiltroEventos,
  TipoEventoAuditoria,
} from './almacen';
export {
  emitir,
  anular,
  buscarDocumento,
  registrarAutorizacion,
  registrarAutorizacionConAvisos,
  corregirFechaAdelantada,
  eventosAuditoria,
  SALTO_MAXIMO_DIAS,
  validarNuevaAutorizacion,
  elegirAutorizacion,
  autorizacionesActivas,
  nombreDeIdentificador,
} from './emision';
export type { OpcionesEmision, OpcionesRegistroAutorizacion, RegistroAutorizacion } from './emision';
export { crearFacturador } from './facturador';
export type { AutorizacionCaja, ConfigFacturador, Facturador, NotaEntrada, OpcionesOperacion, Venta } from './facturador';
export { conSolucion, enlaceError, SOLUCIONES, URL_ERRORES } from './errores';
export { esAutorizacionDePrueba, esCAIDemo, esDocumentoDePrueba, LEYENDA_PRUEBA } from './modo';
export { ErrorExportacion, exportarTexto, inicioExportacion, lineaExportacion, leerExportacionJSONL, separarDocumentosDePrueba, VERSION_EXPORTACION } from './exportacion';
export type { FormatoExportacion, LibroContable } from './exportacion';
export {
  CAUSALES_NO_UTILIZACION,
  decimoDiaHabilDelMesSiguiente,
  documentosNoUtilizados,
  noUtilizadosDelAlmacen,
} from './no-utilizados';
export type { CausalNoUtilizacion, OpcionesNoUtilizados, RangoNoUtilizado, UltimoConsumido } from './no-utilizados';
export { estaAnulado, LEYENDA_ANULADA } from './anulacion';
export { congelar } from './inmutable';
export { renderizarHTML, renderizarTexto } from './render';
export type { OpcionesRender } from './render';
export { contarDocumentos, correlativosDe, documentosPorPaginas, TAMANO_PAGINA, TAMANO_PAGINA_COMPLETOS } from './paginas';
export type { OpcionesPaginas } from './paginas';
export { acumuladorResumenVentas, filaLibroVentas, inicioLibroVentasCSV, libroVentas, libroVentasCSV, lineaLibroVentasCSV, resumenVentas } from './reportes';
export type { FilaLibroVentas, ResumenVentas } from './reportes';
