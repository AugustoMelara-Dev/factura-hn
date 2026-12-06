"""La primera factura con el cliente de Python generado, contra una API en marcha.

    FHN_API_URL=http://127.0.0.1:8787 FHN_LLAVE=fhn_test_… python -m pytest clientes/python

La llave es una de caja del tenant `demo` (`factura-hn-api demo llave --solo-llave`): CAI ficticio, documentos de
prueba sin validez fiscal. Cada emisión verifica el modo del tenant con la misma llave antes del POST, incluso
si se ejecuta la prueba de emisión por separado. Comprueba el correlativo, el total y la leyenda de prueba.
"""

import json
import os
import re
import uuid
from decimal import Decimal
from pathlib import Path

import pytest
from factura_hn_api import AuthenticatedClient
from factura_hn_api.api.documentos import emitir_documento, obtener_documento
from factura_hn_api.api.sesi_ó_n import obtener_sesion
from factura_hn_api.models import DocumentoFiscalModo, RespuestaEmision, RespuestaSesion, SolicitudEmision

RAIZ = Path(__file__).resolve().parent.parent.parent
FACTURA = json.loads((RAIZ / "packages" / "api" / "ejemplos" / "factura.json").read_text(encoding="utf-8"))
LEYENDA_PRUEBA = "DOCUMENTO DE PRUEBA — SIN VALOR FISCAL"


@pytest.fixture(scope="module")
def cliente():
    llave = os.environ.get("FHN_LLAVE")
    if not llave or not llave.startswith("fhn_test_"):
        pytest.fail("FHN_LLAVE debe ser una llave fhn_test_ de caja del demo (factura-hn-api demo llave --solo-llave).")
    url = os.environ.get("FHN_API_URL", "http://127.0.0.1:8787")
    with AuthenticatedClient(base_url=url, token=llave, raise_on_unexpected_status=True, follow_redirects=False) as c:
        yield c


def verificar_tenant_de_prueba(cliente):
    """Detiene el ejemplo si la sesión no confirma que la llave puede emitir en un tenant de prueba."""
    r = obtener_sesion.sync_detailed(client=cliente)
    if r.status_code != 200 or not isinstance(r.parsed, RespuestaSesion) or r.parsed.sesion.modo_tenant != "prueba":
        pytest.fail("La API no confirmó que FHN_LLAVE pertenece a un tenant de prueba.")
    if r.parsed.sesion.puede_emitir is not True:
        pytest.fail("La sesión de prueba aún no puede emitir. Revisa pendientes en GET /v1/sesion.")


def emitir(cliente, clave, repetida=False):
    """Emite factura.json con la clave dada. `repetida`: la clave ya se usó y la API devuelve la respuesta guardada."""
    verificar_tenant_de_prueba(cliente)
    r = emitir_documento.sync_detailed(client=cliente, body=SolicitudEmision.from_dict(FACTURA), idempotency_key=clave)
    assert r.status_code == 201, r.content.decode("utf-8", "replace")
    assert isinstance(r.parsed, RespuestaEmision)
    assert (r.headers.get("idempotency-replayed") == "true") == repetida, dict(r.headers)
    return r.parsed


def centavos(monto):
    """Un monto de la respuesta (número en lempiras) en centavos enteros, como pide la descripción de la API."""
    return int((Decimal(str(monto)) * 100).to_integral_value())


def total_esperado():
    """El total de factura.json: con preciosIncluyenISV, la suma de cantidad × precio de sus líneas."""
    assert FACTURA["documento"]["preciosIncluyenISV"] is True
    return sum(Decimal(l["cantidad"]) * Decimal(l["precioUnitario"]) for l in FACTURA["documento"]["lineas"])


def test_la_llave_es_de_prueba_y_puede_emitir(cliente):
    verificar_tenant_de_prueba(cliente)


def test_emite_una_factura_de_prueba(cliente):
    clave = f"python-{uuid.uuid4()}"
    primera = emitir(cliente, clave)
    doc = primera.documento

    # Correlativo: el número es establecimiento-punto-tipo-correlativo, con el correlativo de 8 dígitos.
    m = re.fullmatch(r"(\d{3})-(\d{3})-01-(\d{8})", doc.numero)
    assert m, doc.numero
    assert int(m.group(3)) == doc.correlativo
    assert doc.tipo_documento == "01"

    # La misma clave devuelve la misma factura, sin consumir otro número.
    repetida = emitir(cliente, clave, repetida=True)
    assert repetida.documento.numero == doc.numero

    # Otra venta (otra clave) toma el correlativo siguiente, sin huecos.
    siguiente = emitir(cliente, f"python-{uuid.uuid4()}").documento
    assert siguiente.correlativo == doc.correlativo + 1

    # Total: 2 × 57.50 con ISV incluido.
    assert centavos(doc.totales.total) == centavos(total_esperado())

    # Desglose del ISV a la tasa del 15 %: con el precio con ISV incluido, el gravado es total / 1.15 y el
    # ISV, la diferencia. Aquí 115.00 = 100.00 gravado al 15 % + 15.00 de ISV, en centavos.
    gravado15 = centavos(doc.totales.additional_properties["importeGravado15"])
    isv15 = centavos(doc.totales.isv15)
    assert gravado15 == centavos(total_esperado() * 100 / 115) == 10000
    assert isv15 == centavos(total_esperado()) - gravado15 == 1500
    assert centavos(doc.totales.isv18) == 0
    assert gravado15 + isv15 == centavos(doc.totales.total)

    # Leyenda de prueba: el documento es de prueba y su representación impresa lo dice.
    assert doc.modo == DocumentoFiscalModo.PRUEBA
    ruta_documento = f"/v1/documentos/{doc.numero}"
    assert primera.enlaces.txt == f"{ruta_documento}.txt"
    texto = cliente.get_httpx_client().get(f"{ruta_documento}.txt")
    assert texto.status_code == 200
    assert LEYENDA_PRUEBA in texto.text

    # El PDF del enlace.
    assert primera.enlaces.pdf == f"{ruta_documento}.pdf"
    pdf = cliente.get_httpx_client().get(f"{ruta_documento}.pdf")
    assert pdf.status_code == 200
    assert pdf.content.startswith(b"%PDF")

    # Y el documento en JSON, con el mismo número.
    guardado = obtener_documento.sync(doc.numero, client=cliente)
    assert guardado.documento.numero == doc.numero
