"""
Robô Navios / ETA — Porto de Santos (fonte pública e gratuita)

Lê a página "Navios esperados – carga" da Autoridade Portuária de Santos,
acha os navios dos processos (pelo IMO ou pelo nome + viagem) e:
  - grava a previsão de chegada (ETA), terminal, agência e DUV do navio;
  - registra o histórico quando o ETA muda;
  - cria alerta "Alteração na previsão de chegada" para aprovação humana
    (a gravação no Sigraweb só acontece depois de aprovada no painel);
  - avisa quando o navio entra na janela de 48 h;
  - avisa quando o navio sai da lista de esperados (provável chegada).
"""
import io
import re
import sys
from datetime import datetime

import pandas as pd
import requests

import comum as C

ROBO = "Robô Porto de Santos"
URL = ("https://www.portodesantos.com.br/informacoes-operacionais/operacoes-portuarias/"
       "navegacao-e-movimento-de-navios/navios-esperados-carga/")
MUDANCA_MIN_MS = 60 * 60 * 1000      # só considera mudança de ETA a partir de 1 hora
JANELA_48H = 48 * 3600 * 1000
DATA_ANTIGA_MS = 24 * 3600 * 1000      # data do Porto mais de 1 dia no passado = lista desatualizada no site
SEM_VALIDA_MS = 36 * 3600 * 1000       # leitura do Semafórico com até 36 h vale mais que a lista do Porto
SEM_DIF_MS = 12 * 3600 * 1000


def previsao_semaforico(p, agora):
    """Previsão de entrada do Semafórico, se a leitura for recente."""
    sem = p.get("semaforico") or {}
    if sem.get("previsaoEntrada") and (sem.get("lidoEm") or 0) >= agora - SEM_VALIDA_MS:
        return sem["previsaoEntrada"]
    return None


def reparar_eta_antigo(p, agora):
    """Se o ETA atual veio do Porto e é uma data velha da lista, volta para a previsão anterior."""
    eta = p.get("etaAtual")
    if not eta or eta >= agora - DATA_ANTIGA_MS or p.get("dtChegadaBrasil") or p.get("atracacao"):
        return None
    if not str(p.get("etaFonte") or "").startswith("Porto"):
        return None
    for h in reversed(list(p.get("etaHistorico") or [])):
        if h.get("para") == eta and h.get("de") and h["de"] > eta:
            return h["de"]
    return None


def limpar_alertas_antigos(db, agora):
    """Descarta alterações de ETA do Porto ainda sem decisão cuja nova data já passou (lista desatualizada)."""
    n = 0
    for a in db.collection(C.COL_ALERTAS).where("status", "==", "novo").stream():
        d = a.to_dict()
        if d.get("tipo") != "eta" or d.get("aprovado") is not None or not str(d.get("fonte") or "").startswith("Porto"):
            continue
        if (d.get("para") or agora) < agora - DATA_ANTIGA_MS:
            a.reference.update({"aprovado": False, "status": "resolvido", "aprovadoPor": ROBO,
                                "motivoDescarte": "data antiga no site do Porto de Santos (já passou)"})
            C.historico(ROBO, "descartou alteração de ETA (data antiga no site do Porto)", d.get("processo", ""),
                        f"{C.fmt(d.get('de'))} → {C.fmt(d.get('para'))}")
            n += 1
    return n


def baixar_html():
    r = requests.get(URL, timeout=60, headers={
        "User-Agent": "RadarNavioCE/1.0 (monitoramento interno de processos; contato: jl.sistemas.aduana@gmail.com)"})
    r.raise_for_status()
    r.encoding = r.apparent_encoding or "utf-8"
    return r.text


def _col(cols, *chaves):
    for c in cols:
        n = C.norm(c)
        if any(k in n for k in chaves):
            return c
    return None


def parse_data(txt):
    txt = str(txt or "").strip()
    m = re.search(r"(\d{1,2})/(\d{1,2})/(\d{2,4})(?:\s+(\d{1,2}):(\d{2}))?", txt)
    if not m:
        return None
    d, mo, a, h, mi = m.groups()
    a = int(a) + (2000 if int(a) < 100 else 0)
    dt = datetime(a, int(mo), int(d), int(h or 12), int(mi or 0), tzinfo=C.BRT)
    return int(dt.timestamp() * 1000)


def ler_tabelas(html):
    """Junta todas as tabelas da página num formato único."""
    linhas = []
    try:
        tabelas = pd.read_html(io.StringIO(html), flavor="lxml")
    except ValueError:
        return linhas
    for t in tabelas:
        if isinstance(t.columns, pd.MultiIndex):
            t.columns = [" ".join(str(x) for x in col if "Unnamed" not in str(x)) for col in t.columns]
        cols = [str(c) for c in t.columns]
        if not any("NAVIO" in C.norm(c) or "SHIP" in C.norm(c) for c in cols):
            # cabeçalho veio como linha comum: promove a primeira linha que contém "Navio"
            for i in range(min(5, len(t))):
                vals = [str(x) for x in t.iloc[i].tolist()]
                if any("NAVIO" in C.norm(v) for v in vals):
                    t = t.iloc[i + 1:].copy()
                    cols = vals
                    break
        t.columns = cols
        c_navio = _col(cols, "NAVIO", "SHIP")
        c_cheg = _col(cols, "CHEG", "ARRIVAL")
        if not c_navio or not c_cheg:
            continue
        c_imo = _col(cols, "IMO")
        c_viagem = _col(cols, "VIAGEM", "VOYAGE")
        c_term = _col(cols, "TERMINAL", "BERCO")
        c_ag = _col(cols, "AGENCIA", "AGENCY")
        c_duv = _col(cols, "DUV")
        c_op = _col(cols, "OPERA")
        c_merc = _col(cols, "MERCADORIA", "CARGO")
        c_band = _col(cols, "BANDEIRA", "FLAG")
        for _, r in t.iterrows():
            navio = str(r.get(c_navio, "") or "").strip()
            if not navio or navio.lower() == "nan" or C.norm(navio) in ("NAVIO", "SHIP"):
                continue
            def g(c, r=r):
                v = None if c is None else r.get(c)
                return "" if v is None or (isinstance(v, float) and pd.isna(v)) else str(v).strip()
            imo = re.sub(r"\D", "", g(c_imo).split(".")[0])
            linhas.append({
                "navio": navio.upper(), "imo": imo, "viagem": g(c_viagem), "eta": parse_data(g(c_cheg)),
                "etaTexto": g(c_cheg), "terminal": g(c_term), "agencia": g(c_ag), "duv": g(c_duv),
                "operacao": g(c_op), "mercadoria": g(c_merc), "bandeira": g(c_band).upper()})
    return linhas


def casar(proc, linhas):
    """Escolhe a linha da lista que corresponde ao navio do processo. Retorna (linha, motivo)."""
    imo = re.sub(r"\D", "", str(proc.get("imo") or ""))
    nome = C.norm(proc.get("navio"))
    viagem = C.norm(proc.get("viagem"))
    cand = [l for l in linhas if imo and l["imo"] == imo] or [l for l in linhas if nome and C.norm(l["navio"]) == nome]
    if not cand:
        return None, "não encontrado"
    if len(cand) == 1:
        return cand[0], "ok"
    if viagem:
        v = [l for l in cand if viagem and (viagem in C.norm(l["viagem"]) or C.norm(l["viagem"]) in viagem)]
        if len(v) == 1:
            return v[0], "ok"
    # mesmo navio aparece mais de uma vez (operações/escalas diferentes): se o ETA for igual, tudo bem
    etas = {l["eta"] for l in cand}
    if len(etas) == 1:
        return cand[0], "ok"
    return None, "ambíguo"


def executar(html=None):
    html = html or baixar_html()
    linhas = ler_tabelas(html)
    if not linhas:
        C.status_robo(ROBO, False, "Página lida, mas nenhuma tabela de navios reconhecida (layout mudou?)")
        C.alerta("erro", "Robô Porto de Santos não reconheceu a página", detalhe="Verificar o layout da página de navios esperados.",
                 chave=f"erro-porto-{datetime.now(C.BRT):%Y%m%d}", gravidade="erro")
        return 1
    C.log(ROBO, f"{len(linhas)} navios na lista de esperados")
    db = C.db()
    agora = C.agora_ms()
    achados = mudancas = antigas = 0
    descartadas = limpar_alertas_antigos(db, agora)
    for p in C.processos_ativos():
        if not p.get("navio") or p.get("dtChegadaBrasil") or p.get("atracacao"):
            continue
        cod = p.get("codigo", p["_id"])
        ref = db.collection(C.COL_PROC).document(p["_id"])
        volta = reparar_eta_antigo(p, agora)
        if volta:
            fix = {"etaAtual": volta, "etaFonte": "previsão anterior (data do Porto estava antiga)", "etaAtualizadoEm": agora, "alertado48h": False}
            ref.update(fix)
            C.historico(ROBO, "ETA restaurado (data antiga no site do Porto)", cod, f"{C.fmt(p.get('etaAtual'))} → {C.fmt(volta)}")
            p.update(fix)
        if not p.get("imo"):
            cad, exato = C.buscar_navio(p.get("navio"))
            if cad:
                p["imo"] = cad["imo"]
                ref.update({"bandeira": p.get("bandeira") or cad.get("bandeira", ""), "imo": cad["imo"], "imoFonte": "cadastro" if exato else f"cadastro (grafia: {cad['navio']})"})
                C.historico(ROBO, "IMO preenchido pelo cadastro de navios", cod,
                            f"{p.get('navio')} → IMO {cad['imo']}" + ("" if exato else f" (no cadastro: {cad['navio']})"))
        linha, motivo = casar(p, linhas)
        if motivo == "ambíguo":
            C.alerta("pendencia", "Navio aparece mais de uma vez na lista do Porto", processo=cod, navio=p["navio"],
                     detalhe="Informe a viagem ou o IMO no processo para o robô escolher a escala certa.",
                     chave=f"amb-{cod}-{datetime.now(C.BRT):%Y%m%d}")
            continue
        if not linha:
            # Saiu da lista? (estava na lista antes e o ETA já passou)
            if p.get("vistoNoPorto") and (p.get("etaAtual") or 0) < agora + 6 * 3600 * 1000:
                if C.alerta("chegada", "Navio saiu da lista de esperados (provável chegada)", processo=cod, navio=p["navio"],
                            detalhe="Confirmar entrada na barra/atracação no Semafórico.",
                            chave=f"saiu-{cod}-{p.get('navio')}"):
                    C.historico(ROBO, "navio saiu da lista de esperados", cod, p["navio"])
                ref.update({"vistoNoPorto": False})
                p["vistoNoPorto"] = False
            continue
        achados += 1
        upd = {"vistoNoPorto": True, "portoUltimaLeitura": agora, "terminalPorto": linha["terminal"],
               "agencia": linha["agencia"], "duv": linha["duv"]}
        if linha["imo"] and not p.get("imo"):
            upd["imo"] = linha["imo"]
        if linha.get("bandeira") and not p.get("bandeira"):
            upd["bandeira"] = linha["bandeira"]
        if linha["viagem"] and not p.get("viagem"):
            upd["viagem"] = linha["viagem"]
        novo = linha["eta"]
        atual = p.get("etaAtual")
        if novo and novo < agora - DATA_ANTIGA_MS:
            # o site do Porto às vezes mantém na lista uma data que já passou: não usa
            upd["portoEtaAntiga"] = novo
            antigas += 1
            novo = None
        sem_prev = previsao_semaforico(p, agora)
        if novo and sem_prev and abs(novo - sem_prev) >= SEM_DIF_MS:
            # o Semafórico (lido há pouco) vale mais que a lista do Porto
            upd["portoEtaIgnorada"] = novo
            novo = None
        if novo and (not atual or abs(novo - atual) >= MUDANCA_MIN_MS):
            if not p.get("etaInicial"):
                upd["etaInicial"] = atual or novo
            upd["etaAtual"] = novo
            upd["etaFonte"] = "Porto de Santos – navios esperados"
            upd["etaAtualizadoEm"] = agora
            hist = list(p.get("etaHistorico") or [])
            hist.append({"de": atual, "para": novo, "fonte": "Porto de Santos", "em": agora})
            upd["etaHistorico"] = hist[-30:]
            if atual:
                mudancas += 1
                dif_h = round((novo - atual) / 3600000)
                C.alerta("eta", "Alteração na previsão de chegada", processo=cod, navio=p["navio"],
                         detalhe=f"{'+' if dif_h > 0 else ''}{dif_h} h · terminal {linha['terminal'] or '—'}",
                         de=atual, para=novo, fonte="Porto de Santos – navios esperados", requer_aprovacao=True,
                         chave=f"eta-{cod}-{novo}")
                C.historico(ROBO, "ETA alterado", cod, f"{C.fmt(atual)} → {C.fmt(novo)}", {"de": atual, "para": novo})
            else:
                C.historico(ROBO, "ETA encontrado", cod, C.fmt(novo))
        eta = upd.get("etaAtual", atual)
        if eta and 0 < eta - agora <= JANELA_48H and not p.get("alertado48h"):
            C.alerta("proximo", "Navio chega em até 48 h", processo=cod, navio=p["navio"],
                     detalhe=f"ETA {C.fmt(eta)} · {linha['terminal'] or ''}", chave=f"48h-{cod}-{p['navio']}", gravidade="info")
            upd["alertado48h"] = True
        ref.update(upd)
        p.update(upd)
        db.collection(C.COL_NAVIOS).document(C.norm(linha["navio"]) + "-" + C.norm(linha["viagem"] or "X")).set(
            {**linha, "atualizadoEm": agora}, merge=True)
    C.status_robo(ROBO, True, f"{len(linhas)} navios na lista · {achados} processos encontrados · {mudancas} mudanças de ETA · {antigas} datas antigas ignoradas · {descartadas} alterações antigas descartadas")
    C.log(ROBO, f"processos encontrados: {achados} · mudanças de ETA: {mudancas} · datas antigas ignoradas: {antigas} · descartadas: {descartadas}")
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
