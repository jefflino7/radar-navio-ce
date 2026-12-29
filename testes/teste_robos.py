"""Teste dos robôs com Firestore e Sigraweb simulados (roda offline)."""
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "robos"))
import comum as C  # noqa: E402

H = 3600 * 1000


class Snap:
    def __init__(self, ref, data):
        self.reference, self.id, self._d = ref, ref.id, data
        self.exists = data is not None

    def to_dict(self):
        return dict(self._d or {})


class Ref:
    def __init__(self, col, id):
        self.col, self.id = col, id

    def get(self):
        return Snap(self, self.col.data.get(self.id))

    def set(self, d, merge=False):
        self.col.data[self.id] = {**(self.col.data.get(self.id) or {}), **d} if merge else dict(d)

    def update(self, d):
        self.col.data[self.id].update(d)

    def delete(self):
        self.col.data.pop(self.id, None)


class Query:
    def __init__(self, col, filtros=()):
        self.col, self.filtros = col, list(filtros)

    def where(self, campo, op, val):
        return Query(self.col, self.filtros + [(campo, op, val)])

    def limit(self, n):
        return self

    def stream(self):
        ops = {"==": lambda a, b: a == b, "<": lambda a, b: a is not None and a < b, ">=": lambda a, b: a is not None and a >= b, ">": lambda a, b: a is not None and a > b}
        for k, v in list(self.col.data.items()):
            if all(ops[o](v.get(c), x) for c, o, x in self.filtros):
                yield Snap(Ref(self.col, k), v)


class Col(Query):
    def __init__(self):
        self.data, self.n = {}, 0
        super().__init__(self)

    def document(self, id):
        return Ref(self, id)

    def add(self, d):
        self.n += 1
        self.data[f"auto{self.n}"] = dict(d)


class DB:
    def __init__(self):
        self.cols = {}

    def collection(self, n):
        return self.cols.setdefault(n, Col())


fake = DB()
C._db = fake
agora = C.agora_ms()

# processo-piloto (dados do vídeo) + um processo sem CE perto da chegada
fake.collection(C.COL_PROC).document("MI260001").set({
    "codigo": "MI-26/0001", "idSigra": "1000001", "importador": "TECIDOS TÉCNICOS EXEMPLO LTDA",
    "cnpj": "00.000.000/0001-91", "navio": "NAVIO EXEMPLO", "viagem": "643W", "bl": "BL0000001",
    "etaAtual": agora + 20 * H, "etaInicial": agora + 20 * H, "etaFonte": "Sigraweb"})
fake.collection(C.COL_PROC).document("MI265900").set({
    "codigo": "MI-26/5900", "idSigra": "1840001", "importador": "CLIENTE TESTE", "navio": "MSC TESTE", "viagem": "NA601R",
    "etaAtual": agora + 3 * 24 * H})

from datetime import datetime  # noqa: E402
eta_novo = datetime.fromtimestamp((agora + 68 * H) / 1000, C.BRT)
html = f"""<html><body>
<h3>Contêineres</h3>
<table><thead><tr><th>Navio Ship</th><th>Bandeira Flag</th><th>Cheg/Arrival d/m/y</th><th>Agência Office</th>
<th>Viagem Voyage</th><th>DUV</th><th>Terminal</th><th>IMO</th></tr></thead><tbody>
<tr><td>NAVIO EXEMPLO</td><td>Singapura</td><td>{eta_novo:%d/%m/%Y %H:%M}</td><td>MAERSK</td><td>643W</td><td>2026123456</td><td>DPW</td><td>9000000</td></tr>
<tr><td>OUTRO NAVIO</td><td>Libéria</td><td>01/01/2027 10:00</td><td>MSC</td><td>X1</td><td>1</td><td>BTP</td><td>9000000</td></tr>
</tbody></table></body></html>"""

import robo_porto_santos as RP  # noqa: E402
print("linhas lidas:", len(RP.ler_tabelas(html)))
RP.executar(html)
p = fake.collection(C.COL_PROC).data["MI260001"]
assert p["imo"] == "9000000" and p["etaAtual"] > agora + 60 * H, p
assert p["etaInicial"] == agora + 20 * H
alertas = fake.collection(C.COL_ALERTAS).data
eta_alerts = [a for a in alertas.values() if a["tipo"] == "eta"]
assert len(eta_alerts) == 1 and eta_alerts[0]["requerAprovacao"], alertas
print("OK  ETA alterado:", C.fmt(eta_alerts[0]["de"]), "->", C.fmt(eta_alerts[0]["para"]))
RP.executar(html)  # segunda vez não pode duplicar
assert len([a for a in fake.collection(C.COL_ALERTAS).data.values() if a["tipo"] == "eta"]) == 1
print("OK  sem duplicar alerta na 2ª execução")


class SigraFalso:
    def __init__(self):
        self.escritas = []

    def ler(self, id_):
        if id_ == "1000001":
            return {"codigoProcesso": "MI-26/0001", "ceMercante": "150000000000001", "docCarga": "BL0000001",
                    "recinto": "8931404", "dtPrevisaoChegada": "2026-12-10T15:19:00Z", "importadorCnpj": "00000000000191"}
        return {"codigoProcesso": "MI-26/5900"}

    def atualizar(self, id_, campos):
        self.escritas.append((id_, campos))


import robo_sigraweb as RS  # noqa: E402
sf = SigraFalso()
# usuário aprova a alteração de ETA no painel
for k, a in fake.collection(C.COL_ALERTAS).data.items():
    if a["tipo"] == "eta":
        a.update({"aprovado": True, "aprovadoPor": "jeff@aduana"})
os.environ["SIGRAWEB_ESCRITA"] = "1"
RS.executar(sf)
p = fake.collection(C.COL_PROC).data["MI260001"]
assert p["ceMercante"] == "150000000000001"
assert sf.escritas and sf.escritas[0][1]["dtPrevisaoChegada"].endswith("Z"), sf.escritas
print("OK  CE lida do Sigraweb e previsão aprovada gravada:", sf.escritas[0])
tipos = sorted({a["tipo"] for a in fake.collection(C.COL_ALERTAS).data.values()})
print("    tipos de alerta:", tipos)

import robo_vigia as RV  # noqa: E402
RV.executar()
semce = [a for a in fake.collection(C.COL_ALERTAS).data.values() if a["processo"] == "MI-26/5900" and a["tipo"] == "ce"]
assert semce, "vigia deveria alertar CE faltando"
print("OK  Vigia:", semce[0]["titulo"])
print("histórico:", len(fake.collection(C.COL_HIST).data), "registros · robôs:", list(fake.collection(C.COL_ROBOS).data))
# CE digitada no Radar sobe para o Sigraweb
fake.collection(C.COL_PROC).data["MI265900"]["ceMercante"] = "152605399999999"
sf2 = SigraFalso()
RS.executar(sf2)
assert ("1840001", {"ceMercante": "152605399999999"}) in sf2.escritas, sf2.escritas
print("OK  CE do Radar gravada no Sigraweb:", sf2.escritas[-1])
# conflito de CE vira pendência
fake.collection(C.COL_PROC).data["MI260001"]["ceMercante"] = "152605388888888"
RS.executar(SigraFalso())
assert any(a["titulo"].startswith("CE diferente") for a in fake.collection(C.COL_ALERTAS).data.values())
print("OK  CE diferente entre os dois sistemas virou pendência")
r, ex = C.buscar_navio("ESPIRITO SANTOS EXPRESS")
assert r and r["imo"] == "9793923" and not ex, r
print("OK  cadastro de navios acha IMO mesmo com grafia diferente:", r)
# cadastro feito no painel tem prioridade sobre a planilha
C._cad = None
fake.collection("ra_cadastro_navios").document("9999999").set({"imo": "9999999", "navio": "NAVIO NOVO DO PAINEL", "bandeira": "BRASIL"})
r, ex = C.buscar_navio("NAVIO NOVO DO PAINEL")
assert r and r["imo"] == "9999999" and ex
print("OK  navio incluído no painel é usado pelos robôs")
# Telegram: alerta criado por script (notificado ausente) é enviado pelo Vigia uma única vez
enviados = []
C.requests.post = lambda url, json=None, timeout=None: enviados.append(json["text"])
os.environ["TELEGRAM_TOKEN"], os.environ["TELEGRAM_CHAT_ID"] = "x", "1"
fake.collection(C.COL_ALERTAS).document("SCRIPT1").set({"tipo": "chegada", "titulo": "Navio chegou à barra (Semafórico)", "processo": "MI-26/0001", "navio": "NAVIO EXEMPLO", "detalhe": "Barra 12/12 08:10", "status": "novo", "gravidade": "ok", "criadoEm": C.agora_ms()})
RV.executar(); RV.executar()
assert sum("chegou à barra" in t for t in enviados) == 1, enviados
print("OK  Telegram avisou o alerta do script uma vez:", [t.splitlines()[0] for t in enviados][:3])
print("TODOS OS TESTES PASSARAM")

# rodar_todos: a lista de processos é lida uma vez só e o cache recebe as gravações
import importlib
C.CACHE_ATIVOS = True; C._ativos = None
leituras = {"n": 0}
orig = fake.collection(C.COL_PROC).stream
def contar():
    leituras["n"] += 1
    return orig()
fake.collection(C.COL_PROC).stream = contar
a1 = C.processos_ativos(); a2 = C.processos_ativos()
assert leituras["n"] == 1 and a1 is a2
C.CACHE_ATIVOS = False; C._ativos = None
print("OK  rodar_todos lê os processos uma vez só")

# trava: duas rodadas pesadas com menos de 45 min de diferença -> a segunda pula; FORCAR=1 roda mesmo assim
import os as _os, rodar_todos as RT
assert RT.rodou_ha_pouco() is False          # primeira rodada: grava o início
assert RT.rodou_ha_pouco() is True           # logo depois: pula
_os.environ["FORCAR"] = "1"; assert RT.rodou_ha_pouco() is False; del _os.environ["FORCAR"]
fake.collection(C.COL_ROBOS).document("_rodada").set({"inicio": C.agora_ms() - 46 * 60000})
assert RT.rodou_ha_pouco() is False          # 46 min depois: roda
print("OK  trava da rodada: cron-job.org + agendamento do GitHub não rodam em dobro")


# ---------- datas antigas no site do Porto e prioridade do Semafórico ----------
agora2 = C.agora_ms()
ant = datetime.fromtimestamp((agora2 - 29 * 24 * H) / 1000, C.BRT)          # 18/11 (já passou)
fut = datetime.fromtimestamp((agora2 + 5 * 24 * H) / 1000, C.BRT)
html2 = f"""<html><body><table><thead><tr><th>Navio Ship</th><th>Bandeira Flag</th><th>Cheg/Arrival d/m/y</th><th>Agência Office</th>
<th>Viagem Voyage</th><th>DUV</th><th>Terminal</th><th>IMO</th></tr></thead><tbody>
<tr><td>CMA CGM TESTE</td><td>Malta</td><td>{ant:%d/%m/%Y}</td><td>X</td><td>3415</td><td>1</td><td>TECON</td><td>9996678</td></tr>
<tr><td>SEM PRIORIDADE</td><td>Malta</td><td>{fut:%d/%m/%Y} 10:00</td><td>X</td><td>9</td><td>2</td><td>TECON</td><td>9111111</td></tr>
</tbody></table></body></html>"""
eta_bom = agora2 + 2 * 24 * H
procs = fake.collection(C.COL_PROC)
# processo com ETA já "estragado" por data antiga do Porto (deve voltar para a previsão anterior)
procs.document("MI269001").set({"codigo": "MI-26/9001", "navio": "CMA CGM TESTE", "imo": "9996678",
    "etaAtual": agora2 - 29 * 24 * H, "etaFonte": "Porto de Santos – navios esperados",
    "etaHistorico": [{"de": eta_bom, "para": agora2 - 29 * 24 * H, "fonte": "Porto de Santos", "em": agora2 - 8 * H}]})
# processo com Semafórico recente: lista do Porto diferente não muda o ETA
procs.document("MI269002").set({"codigo": "MI-26/9002", "navio": "SEM PRIORIDADE", "imo": "9111111", "etaAtual": eta_bom,
    "semaforico": {"previsaoEntrada": eta_bom, "lidoEm": agora2 - 2 * H}})
# alteração antiga pendente (deve ser descartada sozinha)
fake.collection(C.COL_ALERTAS).document("eta-velho").set({"tipo": "eta", "status": "novo", "aprovado": None, "requerAprovacao": True,
    "processo": "MI-26/9001", "de": eta_bom, "para": agora2 - 29 * 24 * H, "fonte": "Porto de Santos – navios esperados"})
n_antes = len([a for a in fake.collection(C.COL_ALERTAS).data.values() if a["tipo"] == "eta"])
RP.executar(html2)
p1 = procs.data["MI269001"]; p2 = procs.data["MI269002"]
assert p1["etaAtual"] == eta_bom and p1.get("portoEtaAntiga"), p1
print("OK  data antiga do Porto ignorada e ETA restaurado")
assert p2["etaAtual"] == eta_bom and p2.get("portoEtaIgnorada"), p2
print("OK  Semafórico recente vale mais que a lista do Porto")
av = fake.collection(C.COL_ALERTAS).data["eta-velho"]
assert av["aprovado"] is False and av["status"] == "resolvido", av
assert len([a for a in fake.collection(C.COL_ALERTAS).data.values() if a["tipo"] == "eta"]) == n_antes
print("OK  alteração de ETA com data antiga descartada sozinha, sem criar nova")

# ---------- e-mail "CE Mercante localizada" ----------
import email_ce as EM  # noqa: E402
enviados = []
EM.enviar_smtp = lambda msg: enviados.append(msg)
agora3 = C.agora_ms()
procs.document("MI269010").set({"codigo": "MI-26/9010", "navio": "CAPE KORTIA", "imo": "9727613", "bandeira": "MALTESA",
    "importador": "IMPORTADOR EXEMPLO LTDA", "bl": "EMSSZ0026", "ceMercante": "152605410930413", "ceLocalizadaEm": agora3 - H,
    "ceSituacao": "MANIFESTADA", "ceFonte": "Siscomex Carga", "etaAtual": agora3 + 24 * H, "cePendenteSigraweb": True})
procs.document("MI269011").set({"codigo": "MI-26/9011", "navio": "X", "ceMercante": "152605410930999", "ceLocalizadaEm": agora3 - 5 * 24 * H})
procs.data["MI260001"]["ceEmailEnviadoEm"] = agora3  # já avisado antes
fake.collection("ra_config").document("emails").set({"cePara": ["operacionalimp@aduana.org"], "ceCc": ["internacional@aduana.org"]})
EM.executar()
assert len(enviados) == 1, [m["Subject"] for m in enviados]
m = enviados[0]
assert "MI-26/9010" in m["Subject"] and m["To"] == "operacionalimp@aduana.org" and m["Cc"] == "internacional@aduana.org", (m["Subject"], m["To"])
assert "152605410930413" in m.get_body(("html",)).get_content()
assert procs.data["MI269010"].get("ceEmailEnviadoEm")
EM.executar()
assert len(enviados) == 1
print("OK  e-mail de CE: 1 enviado (CE antiga ignorada), sem repetir na 2ª rodada")
enviados.clear()
assert EM.enviar_teste() == 0 and len(enviados) == 1 and enviados[0]["Subject"].startswith("[TESTE]") and enviados[0]["To"] == "internacional@aduana.org"
print("OK  e-mail de teste só para o administrador")

# ---------- e-mail agrupado de chegadas do aéreo (fila) ----------
import email_fila as EF  # noqa: E402
enviados.clear()
fila = fake.collection("ra_email_fila")
fila.document("r1").set({"tipo": "cct-aereo", "enviado": False, "data": "17/12/2026", "rodada": "10:00", "proxima": "12:00",
    "chegadas": [{"codigo": "AI-26/9101", "importador": "EXEMPLO A", "docCarga": "123-45678901", "chegada": "17/12 06:42", "localDespacho": "17/12 09:15"},
                 {"codigo": "AI-26/9104", "importador": "EXEMPLO B", "docCarga": "057-99887766", "chegada": "17/12 07:58"}],
    "presencas": [{"codigo": "AI-26/9095", "importador": "EXEMPLO D", "docCarga": "045-1", "chegada": "16/12 22:10", "presenca": "17/12 09:05"}],
    "atencao": [{"codigo": "AI-26/9120", "situacao": "Sem HAWB no Sigraweb", "detalhe": "ETA 17/12"}]})
fila.document("r2").set({"tipo": "cct-aereo", "enviado": False, "data": "17/12/2026", "rodada": "12:00", "chegadas": [], "presencas": []})
EF.executar()
assert len(enviados) == 1, len(enviados)
m = enviados[0]
assert m["Subject"] == "[Aéreo] Chegadas 17/12 – rodada 10:00 – 2 chegaram · 1 presença", m["Subject"]
assert m["To"] == "internacional@aduana.org, atendimento@aduana.org", m["To"]
assert "AI-26/9104" in m.get_body(("html",)).get_content()
assert fila.data["r1"]["enviado"] and fila.data["r2"]["enviado"]
EF.executar(); assert len(enviados) == 1
print("OK  e-mail agrupado do aéreo: 1 por rodada, rodada sem novidade não envia, sem repetir")

# resumo do dia (última rodada), "há X dias", atraso e link do Sigraweb
T0 = 1797534000000  # 17/12/2026 ~18:00 BRT
fila.document("d1").set({"tipo": "cct-aereo-dia", "enviado": False, "data": "17/12/2026", "rodada": "18:00", "criadoEm": T0,
    "chegadas": [{"id": 111, "codigo": "AI-26/9201", "importador": "EXEMPLO LTDA", "docCarga": "1", "chegada": "05/12 19:56", "chegadaIso": "2026-12-05T22:56:00.000Z"}],
    "presencas": [],
    "atencao": [{"codigo": "AI-26/9202", "situacao": "ETA vencido sem chegada", "detalhe": "ETA 16/12 11:30", "etaIso": "2026-12-16T14:30:00.000Z"},
                {"codigo": "AI-26/9203", "situacao": "ETA vencido sem chegada", "detalhe": "ETA 17/12 13:16", "etaIso": "2026-12-17T16:16:00.000Z"}]})
EF.executar()
m = enviados[-1]; h = m.get_body(("html",)).get_content()
assert m["Subject"] == "[Aéreo] Resumo do dia 17/12 – 1 chegou · 2 pendentes", m["Subject"]
assert "há 12 dias" in h and "#c62828" in h and "app.sigraweb.com/#/importacao/111" in h
assert "atrasado 1 dia" in h and h.index("AI-26/9202") < h.index("AI-26/9203")
assert EF.curto_nome("EXEMPLO DE IMPORTADORA COM NOME MUITO LONGO, COMERCIO E SERVICOS LTDA").endswith("…")
print("OK  resumo do dia do aéreo: dias desde a chegada, atraso (mais atrasado primeiro) e link do processo")

# trava contra repetição: 2º resumo do mesmo dia e rodada que repete processos já avisados não saem
n0 = len(enviados)
fila.document("d2").set(dict(fila.data["d1"], enviado=False, para=None, criadoEm=T0 + 60000))
fila.document("r3").set({"tipo": "cct-aereo", "enviado": False, "data": "17/12/2026", "rodada": "14:02", "criadoEm": T0,
    "chegadas": [{"codigo": "AI-26/9101", "chegada": "17/12 06:42"}], "presencas": []})
fila.document("r4").set({"tipo": "cct-aereo", "enviado": False, "data": "17/12/2026", "rodada": "16:00", "criadoEm": T0,
    "chegadas": [{"codigo": "AI-26/9101", "chegada": "17/12 06:42"}, {"codigo": "AI-26/9301", "chegada": "17/12 15:10"}], "presencas": []})
EF.executar()
assert len(enviados) == n0 + 1, len(enviados) - n0
h = enviados[-1].get_body(("html",)).get_content()
assert "AI-26/9301" in h and "AI-26/9101" not in h
assert "repetido" in fila.data["d2"]["obs"] and "repetido" in fila.data["r3"]["obs"]
print("OK  sem e-mail repetido: 1 resumo do dia por data e cada processo avisado uma vez por dia")

# carga Entregue (DUIMP registrada/desembaraçada) não entra no e-mail; rodada só com entregue não envia
n0 = len(enviados)
fila.document("e1").set({"tipo": "cct-aereo", "enviado": False, "data": "18/12/2026", "rodada": "14:00", "criadoEm": T0,
    "chegadas": [], "presencas": [], "mudancas": [{"codigo": "AI-26/9401", "sitAntes": "Recepcionada", "sit": {"situacao": "Entregue"}}]})
fila.document("e2").set({"tipo": "cct-aereo", "enviado": False, "data": "18/12/2026", "rodada": "16:00", "criadoEm": T0,
    "chegadas": [{"codigo": "AI-26/9402", "chegada": "18/12 10:00", "sit": {"situacao": "Recepcionada", "local": "Viracopos", "bloqueado": True}}],
    "presencas": [], "mudancas": [{"codigo": "AI-26/9403", "sitAntes": "Recepcionada", "sit": {"situacao": "Entregue"}}]})
EF.executar()
assert len(enviados) == n0 + 1 and "repetido" not in str(fila.data["e1"].get("obs", "x"))
h = enviados[-1].get_body(("html",)).get_content()
assert "AI-26/9402" in h and "BLOQUEADO" in h and "AI-26/9403" not in h and "Mudou a situação" not in h
print("OK  situação atual no e-mail; carga Entregue fica de fora")

# situação gravada pelo robô do Portal Único (ra_aereo) entra no e-mail da rodada; mudança vinda do Portal também envia
fake.collection("ra_aereo").document("9501").set({"codigo": "AI-26/9501", "sit": {"situacao": "Recepcionada", "local": "Viracopos", "pgFrete": True}})
n0 = len(enviados)
fila.document("p1").set({"tipo": "cct-aereo", "enviado": False, "data": "19/12/2026", "rodada": "10:00", "criadoEm": T0,
    "chegadas": [{"id": 9501, "codigo": "AI-26/9501", "chegada": "19/12 08:00"}], "presencas": []})
fila.document("p2").set({"tipo": "cct-aereo", "origem": "portal-unico", "enviado": False, "data": "19/12/2026", "rodada": "11:00", "criadoEm": T0,
    "chegadas": [], "presencas": [], "atencao": [], "mudancas": [{"codigo": "AI-26/9502", "sitAntes": "Aguardando recepção", "sit": {"situacao": "Recepcionada", "bloqueado": True}}]})
EF.executar()
assert len(enviados) == n0 + 2, len(enviados) - n0
h1 = enviados[-2].get_body(("html",)).get_content(); h2 = enviados[-1].get_body(("html",)).get_content()
assert "PG FRETE" in h1 and "Viracopos" in h1
assert "Mudou a situação" in h2 and "BLOQUEADO" in h2 and "1 mudou de situação" in enviados[-1]["Subject"]
print("OK  situação do Portal Único no e-mail da rodada e aviso de mudança de situação")
