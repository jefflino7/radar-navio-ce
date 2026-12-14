"""Funções comuns dos robôs do Radar Navio/CE Mercante (sem IA, sem créditos do Claude)."""
import json
import os
import re
import time
import unicodedata
from datetime import datetime, timezone, timedelta

import requests

BRT = timezone(timedelta(hours=-3))

# Coleções no Firestore (projeto aduana-radar-navio)
COL_PROC = "ra_processos"
COL_NAVIOS = "ra_navios"
COL_ALERTAS = "ra_alertas"
COL_HIST = "ra_historico"
COL_ROBOS = "ra_robos"

_db = None


def db():
    """Conecta ao Firestore com a conta de serviço guardada no segredo FIREBASE_SA."""
    global _db
    if _db is None:
        import firebase_admin
        from firebase_admin import credentials, firestore
        sa = os.environ.get("FIREBASE_SA")
        if not sa:
            raise SystemExit("Segredo FIREBASE_SA não configurado.")
        firebase_admin.initialize_app(credentials.Certificate(json.loads(sa)))
        _db = firestore.client()
    return _db


def agora_ms():
    return int(time.time() * 1000)


def norm(s):
    s = unicodedata.normalize("NFD", str(s or "").upper())
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return re.sub(r"[^A-Z0-9]", "", s)


def fmt(ms):
    if not ms:
        return "—"
    return datetime.fromtimestamp(ms / 1000, BRT).strftime("%d/%m/%Y %H:%M")


def log(robo, *a):
    print(datetime.now(BRT).strftime("%d/%m %H:%M:%S"), f"[{robo}]", *a, flush=True)


def historico(robo, acao, processo="", detalhe="", dados=None):
    db().collection(COL_HIST).add({
        "quem": robo, "tipoAutor": "robo", "acao": acao, "processo": processo,
        "detalhe": detalhe, "dados": dados or {}, "em": agora_ms()})


def alerta(tipo, titulo, processo="", navio="", detalhe="", de=None, para=None,
           fonte="", requer_aprovacao=False, chave=None, gravidade="atencao"):
    """Cria um alerta. `chave` evita duplicar o mesmo alerta (ex.: mesma mudança de ETA)."""
    doc = {
        "tipo": tipo, "titulo": titulo, "processo": processo, "navio": navio,
        "detalhe": detalhe, "de": de, "para": para, "fonte": fonte,
        "requerAprovacao": requer_aprovacao, "aprovado": None, "aplicado": False,
        "status": "novo", "gravidade": gravidade, "criadoEm": agora_ms()}
    doc["notificado"] = telegram_ativo()
    col = db().collection(COL_ALERTAS)
    if chave:
        ref = col.document(norm(chave)[:300])
        if ref.get().exists:
            return False
        ref.set(doc)
    else:
        col.add(doc)
    telegram(f"⚓ {titulo}\n{processo} {navio}\n{detalhe}".strip())
    return True


def telegram_ativo():
    return bool(os.environ.get("TELEGRAM_TOKEN") and os.environ.get("TELEGRAM_CHAT_ID"))


def telegram(texto):
    tok, chats = os.environ.get("TELEGRAM_TOKEN"), os.environ.get("TELEGRAM_CHAT_ID")
    if not tok or not chats:
        return
    # aceita vários destinatários separados por vírgula (ex.: 123456,789012,-1001234567890)
    for chat in [c.strip() for c in chats.replace(";", ",").split(",") if c.strip()]:
        try:
            requests.post(f"https://api.telegram.org/bot{tok}/sendMessage",
                          json={"chat_id": chat, "text": texto[:3900]}, timeout=20)
        except Exception as e:
            print("Telegram falhou:", e)


def status_robo(nome, ok, mensagem, extra=None):
    db().collection(COL_ROBOS).document(nome).set({
        "nome": nome, "ok": ok, "mensagem": mensagem, "ultimaExecucao": agora_ms(),
        **(extra or {})}, merge=True)


_ativos = None
CACHE_ATIVOS = False   # rodar_todos.py liga


def processos_ativos():
    """Processos marítimos ainda não encerrados.
    Lidos uma vez só por execução (os robôs rodam juntos em rodar_todos.py) para economizar a cota gratuita do Firestore.
    Os robôs atualizam o próprio dicionário quando gravam, então o próximo robô já vê o valor novo."""
    global _ativos
    if CACHE_ATIVOS and _ativos is not None:
        return _ativos
    out = []
    for d in db().collection(COL_PROC).stream():
        p = d.to_dict()
        p["_id"] = d.id
        if p.get("encerrado") or p.get("cancelado"):
            continue
        out.append(p)
    _ativos = out
    return out


# ---------- cadastro de navios (dados/navios.json: IMO, nome, bandeira) ----------
_cad = None


def _lev(a, b):
    if abs(len(a) - len(b)) > 2:
        return 9
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def buscar_navio(nome):
    """Procura o navio no cadastro. Retorna (registro, exato) ou (None, False).
    Aceita até 2 letras de diferença (ex.: ESPIRITO SANTOS EXPRESS × ESPIRITO SANTO EXPRESS) se houver um único candidato."""
    global _cad
    if _cad is None:
        caminho = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "dados", "navios.json")
        try:
            base = {n["imo"]: n for n in json.load(open(caminho, encoding="utf-8"))}
        except Exception:
            base = {}
        try:  # inclusões/alterações feitas no painel (coleção ra_cadastro_navios)
            for d in db().collection("ra_cadastro_navios").stream():
                n = d.to_dict()
                if n.get("inativo"):
                    base.pop(n.get("imo"), None)
                elif n.get("imo") and n.get("navio"):
                    base[n["imo"]] = n
        except Exception as e:
            print("Cadastro do painel não lido:", e)
        _cad = list(base.values())
    k = norm(nome)
    if not k:
        return None, False
    for n in _cad:
        if norm(n["navio"]) == k:
            return n, True
    cand = [n for n in _cad if _lev(norm(n["navio"]), k) <= 2]
    return (cand[0], False) if len(cand) == 1 else (None, False)
