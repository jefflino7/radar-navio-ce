"""
Robô Sigraweb (API pública oficial do Sigraweb)

1. LEITURA: para cada processo do Radar com "ID Sigra", lê no Sigraweb:
   CE Mercante, Doc. Carga, recinto, previsão de chegada, chegada no Brasil,
   presença de carga, liberação da Marinha Mercante, registro, status.
   - CE Mercante apareceu  -> alerta "CE localizada"
   - Chegada no Brasil     -> alerta "Navio chegou"
   - Previsão do Sigraweb diferente da do Porto -> pendência "divergência"
   - Processo encerrado/cancelado -> sai do monitoramento
2. ESCRITA (só com SIGRAWEB_ESCRITA=1): grava no Follow-up a nova Previsão de
   Chegada (dtPrevisaoChegada) das alterações APROVADAS no painel, e registra
   tudo no histórico. Sem aprovação, nada é escrito.

Segredos: SIGRAWEB_API_KEY (dada pelo administrador do Sigraweb), SIGRAWEB_ESCRITA.
"""
import os
import sys
import time
from datetime import datetime, timezone

import requests

import comum as C

ROBO = "Robô Sigraweb"
BASE = "https://api.sigraweb.com/api/publico/processo"
CAMPOS = ["codigoProcesso", "importadorCnpj", "ceMercante", "docCarga", "docCargaMaster", "recinto",
          "localEmbarque", "dtEmbarque", "dtPrevisaoChegada", "dtChegadaBrasil", "dtPresencaCarga",
          "dtLiberacaoMarinhaMercante", "dtRegistro", "status", "cancelado", "dtEncerramento"]
DIVERGENCIA_MS = 24 * 3600 * 1000


def ms(v):
    """Converte data do Sigraweb (YYYY-MM-DD ou ISO) em milissegundos."""
    if not v:
        return None
    s = str(v).replace("Z", "+00:00")
    try:
        dt = datetime.fromisoformat(s if "T" in s else s[:10] + "T12:00:00-03:00")
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=C.BRT)
    return int(dt.timestamp() * 1000)


def ce_valida(v):
    """CE Mercante tem 15 dígitos; '0', vazio ou texto não contam."""
    d = "".join(ch for ch in str(v or "") if ch.isdigit())
    return d if len(d) == 15 and set(d) != {"0"} else ""


def iso(msv):
    return datetime.fromtimestamp(msv / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class Sigra:
    def __init__(self, chave):
        self.s = requests.Session()
        self.s.headers.update({"api-key": chave, "Content-Type": "application/json"})

    def ler(self, id_sigra):
        r = self.s.get(f"{BASE}/{id_sigra}", timeout=40)
        r.raise_for_status()
        return r.json()

    def atualizar(self, id_sigra, campos):
        r = self.s.put(f"{BASE}/{id_sigra}/atualizar", json=campos, timeout=40)
        r.raise_for_status()
        return r


def executar(cliente=None):
    chave = os.environ.get("SIGRAWEB_API_KEY")
    if not chave and cliente is None:
        C.status_robo(ROBO, False, "Aguardando a api-key do Sigraweb (segredo SIGRAWEB_API_KEY)")
        C.log(ROBO, "sem api-key; nada a fazer")
        return 0
    sg = cliente or Sigra(chave)
    escrita = os.environ.get("SIGRAWEB_ESCRITA") == "1"
    db = C.db()
    agora = C.agora_ms()
    lidos = erros = escritos = 0
    procs = {p["_id"]: p for p in C.processos_ativos()}
    # processos com alteração de ETA ainda não gravada: não gerar "divergência" repetida
    eta_pendente = {a.to_dict().get("processo") for a in db.collection(C.COL_ALERTAS).where("aplicado", "==", False).stream()
                    if a.to_dict().get("tipo") == "eta" and a.to_dict().get("aprovado") is not False}

    # ---------- 1. leitura ----------
    for pid, p in procs.items():
        idsg = str(p.get("idSigra") or "").strip()
        if not idsg:
            continue
        cod = p.get("codigo", pid)
        try:
            d = sg.ler(idsg)
            if isinstance(d, dict) and "processo" in d and isinstance(d["processo"], dict):
                d = d["processo"]
        except Exception as e:
            erros += 1
            C.log(ROBO, cod, "erro na leitura:", e)
            continue
        lidos += 1
        antes = p.get("sigra") or {}
        sig = {k: d.get(k) for k in CAMPOS}
        upd = {"sigra": sig, "sigraLidoEm": agora}
        ce_sg, ce_ra = ce_valida(sig.get("ceMercante")), ce_valida(p.get("ceMercante"))
        if ce_sg and not ce_ra:
            # Sigraweb -> Radar
            upd["ceMercante"] = ce_sg
            upd["ceLocalizadaEm"] = agora
            upd["cePendenteSigraweb"] = False
            C.alerta("ce", "CE Mercante localizada", processo=cod, navio=p.get("navio", ""),
                     detalhe=f"CE {ce_sg} preenchida no Sigraweb", chave=f"ce-{cod}-{ce_sg}", gravidade="ok")
            C.historico(ROBO, "CE Mercante localizada (Sigraweb → Radar)", cod, ce_sg)
        elif ce_ra and not ce_sg:
            # Radar -> Sigraweb
            if escrita:
                try:
                    sg.atualizar(idsg, {"ceMercante": ce_ra})
                    upd["cePendenteSigraweb"] = False
                    C.historico(ROBO, "CE Mercante gravada no Sigraweb (Radar → Sigraweb)", cod, ce_ra)
                except Exception as e:
                    upd["cePendenteSigraweb"] = True
                    C.historico(ROBO, "ERRO ao gravar CE no Sigraweb", cod, str(e)[:200])
            else:
                upd["cePendenteSigraweb"] = True
        elif ce_sg and ce_ra and ce_sg != ce_ra:
            C.alerta("pendencia", "CE diferente entre Sigraweb e Radar", processo=cod, navio=p.get("navio", ""),
                     detalhe=f"Sigraweb {ce_sg} × Radar {ce_ra}. Confira e corrija um dos dois.",
                     chave=f"cediv-{cod}-{ce_sg}-{ce_ra}", gravidade="erro")
        elif ce_sg and ce_ra:
            upd["cePendenteSigraweb"] = False
        for campo_sg, campo_ra, titulo in (("dtChegadaBrasil", "dtChegadaBrasil", "Chegada no Brasil registrada"),
                                           ("dtPresencaCarga", "dtPresencaCarga", "Presença de carga registrada"),
                                           ("dtLiberacaoMarinhaMercante", "dtMarinhaMercante", "Marinha Mercante liberada"),
                                           ("dtRegistro", "dtRegistro", "DUIMP registrada")):
            v = ms(sig.get(campo_sg))
            if v and not p.get(campo_ra):
                upd[campo_ra] = v
                C.historico(ROBO, titulo, cod, C.fmt(v))
                if campo_sg == "dtChegadaBrasil":
                    C.alerta("chegada", "Navio chegou", processo=cod, navio=p.get("navio", ""),
                             detalhe=f"Chegada no Brasil {C.fmt(v)}", chave=f"cheg-{cod}", gravidade="ok")
        for k_sg, k_ra in (("docCarga", "docCarga"), ("recinto", "recinto"), ("importadorCnpj", "cnpj"), ("localEmbarque", "localEmbarque")):
            if sig.get(k_sg) and not p.get(k_ra):
                upd[k_ra] = str(sig[k_sg])
        if sig.get("cancelado") or sig.get("dtEncerramento"):
            upd["encerrado"] = True
            C.historico(ROBO, "processo encerrado/cancelado no Sigraweb — sai do monitoramento", cod)
        # divergência de previsão
        prev_sg, eta = ms(sig.get("dtPrevisaoChegada")), p.get("etaAtual")
        if prev_sg and not p.get("etaAtual"):
            upd["etaAtual"] = prev_sg
            upd["etaInicial"] = p.get("etaInicial") or prev_sg
            upd["etaFonte"] = "Sigraweb"
        elif prev_sg and eta and abs(prev_sg - eta) >= DIVERGENCIA_MS and cod not in eta_pendente:
            C.alerta("divergencia", "Previsão do Sigraweb diferente da fonte externa", processo=cod, navio=p.get("navio", ""),
                     detalhe=f"Sigraweb {C.fmt(prev_sg)} · {p.get('etaFonte', 'fonte externa')} {C.fmt(eta)}",
                     de=prev_sg, para=eta, fonte=p.get("etaFonte", ""), requer_aprovacao=True,
                     chave=f"div-{cod}-{prev_sg}-{eta}")
        db.collection(C.COL_PROC).document(pid).update(upd)
        procs[pid].update(upd)
        time.sleep(0.4)

    # ---------- 2. escrita das alterações aprovadas ----------
    pend = db.collection(C.COL_ALERTAS).where("aprovado", "==", True).where("aplicado", "==", False).stream()
    for a in pend:
        al = a.to_dict()
        if al.get("tipo") not in ("eta", "divergencia") or not al.get("para"):
            continue
        p = next((x for x in procs.values() if x.get("codigo") == al.get("processo")), None)
        if not p or not p.get("idSigra"):
            a.reference.update({"aplicado": False, "erroAplicacao": "Processo sem ID Sigra"})
            continue
        if not escrita:
            a.reference.update({"aguardandoEscrita": True})
            C.log(ROBO, al["processo"], "aprovado, mas a escrita está desligada (SIGRAWEB_ESCRITA≠1)")
            continue
        try:
            sg.atualizar(p["idSigra"], {"dtPrevisaoChegada": iso(al["para"])})
            a.reference.update({"aplicado": True, "aplicadoEm": C.agora_ms(), "aguardandoEscrita": False})
            C.historico(ROBO, "Previsão de Chegada atualizada no Sigraweb", al["processo"],
                        f"{C.fmt(al.get('de'))} → {C.fmt(al['para'])} (aprovado por {al.get('aprovadoPor', '?')})")
            escritos += 1
        except Exception as e:
            a.reference.update({"erroAplicacao": str(e)[:300]})
            C.historico(ROBO, "ERRO ao gravar no Sigraweb", al["processo"], str(e)[:300])

    msg = f"{lidos} processos lidos · {escritos} previsões gravadas · {erros} erros" + ("" if escrita else " · escrita desligada")
    C.status_robo(ROBO, erros == 0, msg)
    C.log(ROBO, msg)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(executar())
    except Exception as e:
        C.log(ROBO, "ERRO", e)
        try:
            C.status_robo(ROBO, False, f"Erro: {e}")
        finally:
            sys.exit(1)
