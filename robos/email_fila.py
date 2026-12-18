"""Caixa de saída de e-mails (ra_email_fila): o robô do GitHub envia pela conta noreply@aduana.org.

Hoje: resumo agrupado do Robô Consultar CCT (aéreo), um e-mail por rodada com chegadas, presenças
e, uma vez por dia, o que precisa de atenção. Quem grava na fila é o script do Tampermonkey.
"""
import html
import re
from datetime import datetime, timedelta, timezone
import sys

import comum as C
import email_ce as EC

ROBO = "Robô E-mail Chegadas"
COL_FILA = "ra_email_fila"
PADRAO_AEREO = ["internacional@aduana.org", "atendimento@aduana.org"]
F = EC.F
e = lambda s: html.escape(str(s or ""))


SUFIXOS = re.compile(r"[\s,.-]*\b(LTDA\.?|S\.?\s?/?A\.?|EIRELI|ME|EPP)\s*$", re.I)


def curto_nome(nome, maximo=30):
    """Importador numa linha só: tira LTDA/S.A. do fim e corta nomes longos."""
    n = str(nome or "").strip()
    for _ in range(2):
        n = SUFIXOS.sub("", n).strip(" ,.-")
    return n if len(n) <= maximo else n[: maximo - 1].rstrip(" ,.-") + "…"


SIGRA = "https://app.sigraweb.com/#/importacao/"
VERMELHO = "#c62828"


def _iso(v):
    try:
        return datetime.fromisoformat(str(v).replace("Z", "+00:00")) if v else None
    except ValueError:
        return None


def _agora(d):
    return datetime.fromtimestamp((d.get("criadoEm") or C.agora_ms()) / 1000, timezone.utc)


def dias_desde(iso, agora):
    """'hoje', 'há 1 dia', 'há 12 dias' e se está acima de 2 dias (armazenagem correndo)."""
    t = _iso(iso)
    if not t:
        return "", False
    brt = timedelta(hours=-3)                           # conta por dia de calendário em Brasília
    n = ((agora + brt).date() - (t + brt).date()).days
    return ("hoje" if n <= 0 else f"há {n} dia" + ("s" if n > 1 else "")), n > 2


def atraso(iso, agora):
    t = _iso(iso)
    if not t or t >= agora:
        return "", 0
    h = (agora - t).total_seconds() / 3600
    if h < 24:
        return f"atrasado {int(h)}h", h
    n = int(h // 24)
    return f"atrasado {n} dia" + ("s" if n > 1 else ""), h


class Cel:
    """Célula com estilo próprio (link, vermelho, negrito)."""
    def __init__(self, txt, href="", cor="", negrito=False, html_=""):
        self.txt, self.href, self.cor, self.negrito, self.html = txt, href, cor, negrito, html_


def _selo(txt, cor):
    return f'<span style="display:inline-block;background:{cor};color:#fff;font-size:11px;font-weight:bold;padding:1px 6px;margin-left:4px">{e(txt)}</span>'


SIT_COR = {"recepcionada": "#14975a", "manifestada": "#7a819c", "bloqueada": VERMELHO}


def situacao_cel(x):
    """Situação atual da carga no CCT (Portal Único): 'Recepcionada · Viracopos 18/12 11:22' + selos."""
    st = x.get("sit") or {}
    if not st.get("situacao"):
        return Cel("ainda não consultada" if x.get("docCarga") else "", cor="#7a819c")
    cor = SIT_COR.get(str(st["situacao"]).lower(), "#18203f")
    h = f'<b style="color:{cor}">{e(st["situacao"])}</b>'
    if st.get("carregamento"):
        h += f' · {e(st["carregamento"])}'
    det = " ".join(v for v in (st.get("local"), st.get("quando")) if v)
    if det:
        h += f' <span style="color:#7a819c;font-size:12px">· {e(det)}</span>'
    if st.get("bloqueado"):
        h += _selo("BLOQUEADO", VERMELHO)
    if st.get("pgFrete"):
        h += _selo("PG FRETE", "#b45309")
    if st.get("divergencia"):
        h += _selo("DIVERGÊNCIA", "#6d28d9")
    return Cel("", html_=h)


def _proc(x):
    return Cel(x.get("codigo"), SIGRA + str(x["id"]) if x.get("id") else "", negrito=True)


def _tabela(cab, linhas, cor):
    td = f"{F}padding:8px 10px;white-space:nowrap;"
    th = "".join(f'<th nowrap style="{td}text-align:left;background:{cor}14;color:#33405e;font-size:12px;border-bottom:2px solid {cor}">{e(c)}</th>' for c in cab)

    def cel(v):
        c = v if isinstance(v, Cel) else Cel(v)
        txt = c.html or e(c.txt) or "—"
        estilo = f"color:{c.cor or '#18203f'};" + ("font-weight:bold;" if c.negrito else "")
        if c.href:
            txt = f'<a href="{e(c.href)}" style="color:#3b1fa6;text-decoration:underline">{txt}</a>'
        return f'<td nowrap style="{td}border-bottom:1px solid #eef1f7;font-size:13px;{estilo}">{txt}</td>'
    tr = "".join("<tr>" + "".join(cel(v) for v in l) + "</tr>" for l in linhas)
    return f'<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border:1px solid #e3e7f1;border-collapse:collapse"><tr>{th}</tr>{tr}</table>'


def _secao(icone, titulo, n, cor, conteudo, sub=""):
    """Título em faixa colorida com a cor da etapa (a mesma do card lá em cima)."""
    s = f'<div style="{F}font-size:12px;color:#7a819c;padding:5px 0 0">{e(sub)}</div>' if sub else ""
    return (f'<tr><td style="padding:18px 22px 0"><table role="presentation" cellpadding="0" cellspacing="0" style="width:100%"><tr>'
            f'<td style="background:{cor};padding:8px 12px;{F}font-size:14px;font-weight:bold;color:#fff">{icone}&nbsp; {e(titulo)}</td>'
            f'<td align="right" style="background:{cor};padding:8px 12px;{F}font-size:14px;font-weight:bold;color:#fff">{n}</td></tr></table>{s}</td></tr>'
            f'<tr><td style="padding:6px 22px 4px">{conteudo}</td></tr>')


def _card(n, txt, cor):
    return f'<td style="background:{cor};border-radius:8px;padding:10px 12px;{F}color:#fff;width:33%"><div style="font-size:24px;font-weight:bold">{n}</div><div style="font-size:12px">{e(txt)}</div></td>'


def _ha(x, agora):
    t, alerta = dias_desde(x.get("chegadaIso"), agora)
    return Cel(t, cor=VERMELHO if alerta else "", negrito=alerta)


def entregue(x):
    """Carga entregue (DUIMP registrada e desembaraçada): fora do e-mail, o robô não acompanha."""
    st = x.get("sit") or {}
    return str(st.get("situacao") or "").strip().lower().startswith("entregue")


def montar_cct_aereo(d):
    """Um e-mail por rodada (tipo cct-aereo) ou o resumo do dia na última rodada (tipo cct-aereo-dia)."""
    dia = d.get("tipo") == "cct-aereo-dia"
    agora = _agora(d)
    d = dict(d, **{k: [x for x in d.get(k) or [] if not entregue(x)] for k in ("chegadas", "presencas", "mudancas", "atencao")})
    ch, pr = d.get("chegadas") or [], d.get("presencas") or []
    at = []
    for x in d.get("atencao") or []:
        txt, h = atraso(x.get("etaIso"), agora)
        at.append((h, x, txt))
    at.sort(key=lambda t: -t[0])                       # mais atrasados primeiro
    data, rod = d.get("data", ""), d.get("rodada", "")
    partes = [f"{len(ch)} " + ("chegaram" if len(ch) > 1 else "chegou")] if ch else []
    if pr:
        partes.append(f"{len(pr)} presença" + ("s" if len(pr) > 1 else ""))
    nmu = len(d.get("mudancas") or [])
    if nmu:
        partes.append(f"{nmu} mudou de situação" if nmu == 1 else f"{nmu} mudaram de situação")
    if dia and at:
        partes.append(f"{len(at)} pendente" + ("s" if len(at) > 1 else ""))
    if dia:
        assunto = f"[Aéreo] Resumo do dia {data[:5]}" + (" – " + " · ".join(partes) if partes else " – sem novidades")
    else:
        assunto = f"[Aéreo] Chegadas {data[:5]} – rodada {rod}" + (" – " + " · ".join(partes) if partes else "")
    cards = (_card(len(ch), "chegaram no Brasil" + (" hoje" if dia else ""), "#14975a") + '<td style="width:8px"></td>'
             + _card(len(pr), "presença de carga registrada", "#1769c2") + '<td style="width:8px"></td>'
             + _card(len(at), "pendentes" if dia else "precisam de atenção", "#b45309"))
    corpo = ""
    if ch:
        corpo += _secao("✈", "Chegaram no Brasil" + (" hoje" if dia else ""), len(ch), "#14975a",
                        _tabela(["Processo", "Importador", "Doc. Carga", "Chegada no Brasil", "Há quanto tempo", "Situação atual da carga"],
                                [(_proc(x), curto_nome(x.get("importador")), x.get("docCarga"), x.get("chegada"), _ha(x, agora), situacao_cel(x)) for x in ch], "#14975a"),
                        "Encontradas nas consultas de hoje" if dia else "Datas novas encontradas nesta rodada · em vermelho: chegou há mais de 2 dias (armazenagem correndo)")
    if pr:
        corpo += _secao("📦", "Presença de carga registrada", len(pr), "#1769c2",
                        _tabela(["Processo", "Importador", "Doc. Carga", "Presença de carga", "Há quanto tempo", "Situação atual da carga"],
                                [(_proc(x), curto_nome(x.get("importador")), x.get("docCarga"), x.get("presenca"), _ha(x, agora), situacao_cel(x)) for x in pr], "#1769c2"))
    mu = d.get("mudancas") or []                      # situação da carga mudou no Portal Único (ex.: Manifestada → Recepcionada, bloqueio)
    if mu:
        corpo += _secao("🔄", "Mudou a situação da carga", len(mu), "#6d28d9",
                        _tabela(["Processo", "Importador", "Doc. Carga", "Antes", "Situação atual da carga"],
                                [(_proc(x), curto_nome(x.get("importador")), x.get("docCarga"), Cel(x.get("sitAntes"), cor="#7a819c"), situacao_cel(x)) for x in mu], "#6d28d9"),
                        "Consulta da Situação Atual no Portal Único (CCT)")
    if at:
        linhas = [(_proc(x), curto_nome(x.get("importador")), x.get("docCarga") or ("sem HAWB" if "HAWB" in str(x.get("situacao")) else ""),
                   x.get("situacao"), x.get("detalhe"), Cel(txt, cor=VERMELHO, negrito=True) if txt else "", situacao_cel(x)) for _, x, txt in at]
        corpo += _secao("⚠", "Ficaram pendentes" if dia else "Precisam de atenção", len(at), "#b45309",
                        _tabela(["Processo", "Importador", "Doc. Carga", "Motivo", "Detalhe", "Atraso", "Situação atual da carga"], linhas, "#b45309"),
                        "Os mais atrasados primeiro" + ("" if dia else " · só aparecem aqui uma vez por dia"))
    pr_ = re.split(r"[,;\s]+", str(d.get("proxima") or ""))[0]
    if dia:
        rodape = "Fechamento do dia: tudo o que o robô encontrou hoje no CCT Aéreo. Amanhã ele volta às rodadas normais. "
        intro = f"Resumo do dia <b>{e(data)}</b> do <b>CCT Aéreo</b> (última rodada às {e(rod)}):"
    else:
        rodape = f"Próxima rodada: {pr_}. " if pr_ else ""
        intro = f"Resumo da consulta ao <b>CCT Aéreo</b> da rodada das <b>{e(rod)} de {e(data)}</b>:"
    corpo_html = f"""<div style="background:#f3f5fa;padding:24px 0"><table role="presentation" cellpadding="0" cellspacing="0" style="max-width:980px;width:100%;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;border:1px solid #e3e7f1">
<tr><td style="background:#3b1fa6;padding:14px 22px;{F}color:#fff;font-size:15px;font-weight:bold">Robô Consultar CCT <span style="font-weight:normal;opacity:.85">· Aéreo · {"Resumo do dia" if dia else "Aduana Projetos"}</span></td></tr>
<tr><td style="padding:20px 22px 4px;{F}color:#18203f;font-size:14px">Prezados,<br><br>{intro}</td></tr>
<tr><td style="padding:10px 22px"><table role="presentation" cellpadding="0" cellspacing="0" style="width:100%"><tr>{cards}</tr></table></td></tr>
{corpo}
<tr><td style="padding:16px 22px 20px;{F}color:#7a819c;font-size:12px;border-top:1px solid #eef1f7">{e(rodape)}As datas já foram gravadas no Sigraweb pela consulta ao CCT. Clique no número do processo para abrir no Sigraweb.<br>Mensagem automática do Robô Consultar CCT — não responda este e-mail.</td></tr></table></div>"""
    linhas = [("Resumo do dia " + data if dia else f"Resumo do CCT Aéreo – rodada das {rod} de {data}"), ""]
    for t, l, k in (("CHEGARAM NO BRASIL", ch, "chegada"), ("PRESENÇA DE CARGA", pr, "presenca")):
        if l:
            linhas += [t] + [f"▸ {x.get('codigo')} · {x.get('importador') or ''} · {x.get('docCarga') or ''} · {x.get(k) or ''} · {dias_desde(x.get('chegadaIso'), agora)[0]}" for x in l] + [""]
    if at:
        linhas += ["PENDENTES" if dia else "PRECISAM DE ATENÇÃO"] + [f"▸ {x.get('codigo')} · {x.get('docCarga') or ''} · {x.get('situacao')} · {x.get('detalhe') or ''} · {txt}" for _, x, txt in at] + [""]
    linhas += ["Mensagem automática — não responda."]
    return assunto, "\r\n".join(linhas), corpo_html


def enriquecer(db, d):
    """Põe em cada processo a Situação Atual da carga gravada pelo robô do Portal Único (ra_aereo/{id Sigraweb})."""
    cache = {}
    for k in ("chegadas", "presencas", "atencao"):
        for x in d.get(k) or []:
            if x.get("sit") or not x.get("id"):
                continue
            i = str(x["id"])
            if i not in cache:
                snap = db.collection("ra_aereo").document(i).get()
                cache[i] = (snap.to_dict() or {}).get("sit") if snap.exists else None
            if cache[i]:
                x["sit"] = cache[i]
    return d


def chaves(d):
    return {("ch", x.get("codigo")) for x in d.get("chegadas") or []} | {("pr", x.get("codigo")) for x in d.get("presencas") or []}


def executar():
    import os
    if not os.environ.get("SMTP_SENHA") and EC.enviar_smtp is None:
        C.log(ROBO, "sem SMTP_SENHA; fila de e-mails não enviada")
        return 0
    db = C.db()
    cfg = EC.config(db)
    para = cfg.get("aereoPara") or PADRAO_AEREO
    cc = cfg.get("aereoCc") or []
    if cfg.get("aereoAtivo") is False:
        C.log(ROBO, "e-mail de chegadas do aéreo desligado no painel")
        return 0
    remetente = os.environ.get("SMTP_USUARIO") or "noreply@aduana.org"
    envia = EC.enviar_smtp or EC._smtp_envia
    from email.message import EmailMessage
    from email.utils import formataddr, make_msgid
    n = erros = 0
    ja = {}                                            # data -> o que já foi enviado nesse dia (trava contra repetição)

    def enviados_do_dia(data):
        if data not in ja:
            r = {"dia": False, "itens": set()}
            for x in db.collection(COL_FILA).where("data", "==", data).stream():
                v = x.to_dict()
                if v.get("enviado") and v.get("para"):    # só os que saíram de verdade
                    r["dia"] = r["dia"] or v.get("tipo") == "cct-aereo-dia"
                    if v.get("tipo") == "cct-aereo":
                        r["itens"] |= chaves(v)
            ja[data] = r
        return ja[data]

    pendentes = sorted(db.collection(COL_FILA).where("enviado", "==", False).limit(50).stream(),
                       key=lambda x: x.to_dict().get("criadoEm") or 0)
    for doc in pendentes:
        d = doc.to_dict()
        d = dict(d, **{k: [x for x in d.get(k) or [] if not entregue(x)] for k in ("chegadas", "presencas", "mudancas", "atencao")})
        tem = d.get("chegadas") or d.get("presencas") or d.get("mudancas") or (d.get("tipo") == "cct-aereo-dia" and d.get("atencao"))
        if d.get("tipo") not in ("cct-aereo", "cct-aereo-dia") or not tem:
            doc.reference.update({"enviado": True, "enviadoEm": C.agora_ms(), "obs": "sem novidade ou tipo desconhecido"})
            continue
        feito = enviados_do_dia(d.get("data", ""))
        if d["tipo"] == "cct-aereo-dia" and feito["dia"]:
            doc.reference.update({"enviado": True, "enviadoEm": C.agora_ms(), "obs": "repetido: resumo do dia já enviado"})
            continue
        if d["tipo"] == "cct-aereo":
            d["chegadas"] = [x for x in d.get("chegadas") or [] if ("ch", x.get("codigo")) not in feito["itens"]]
            d["presencas"] = [x for x in d.get("presencas") or [] if ("pr", x.get("codigo")) not in feito["itens"]]
            if not d["chegadas"] and not d["presencas"] and not d.get("mudancas"):
                doc.reference.update({"enviado": True, "enviadoEm": C.agora_ms(), "obs": "repetido: estes processos já foram avisados hoje"})
                continue
        try:
            enriquecer(db, d)
        except Exception as ex:                       # sem a situação, o e-mail sai igual
            C.log(ROBO, "situação da carga indisponível", ex)
        assunto, texto, corpo = montar_cct_aereo(d)
        msg = EmailMessage()
        msg["Subject"], msg["From"], msg["To"] = assunto, formataddr(("Robô Consultar CCT", remetente)), ", ".join(para)
        if cc:
            msg["Cc"] = ", ".join(cc)
        msg["Message-ID"] = make_msgid(domain=remetente.split("@")[-1])
        msg.set_content(texto)
        msg.add_alternative(corpo, subtype="html")
        try:
            envia(msg)
        except Exception as ex:
            erros += 1
            C.log(ROBO, "ERRO ao enviar", doc.id, ex)
            continue
        doc.reference.update({"enviado": True, "enviadoEm": C.agora_ms(), "para": para})
        if d["tipo"] == "cct-aereo-dia":
            feito["dia"] = True
        else:
            feito["itens"] |= chaves(d)
        C.historico(ROBO, "e-mail de chegadas do aéreo enviado", "", f"rodada {d.get('rodada')} de {d.get('data')} · {len(d.get('chegadas') or [])} chegadas · {len(d.get('presencas') or [])} presenças")
        n += 1
    C.status_robo(ROBO, not erros, f"{n} e-mails de chegadas do aéreo enviados" + (f" · {erros} com erro" if erros else ""))
    C.log(ROBO, f"e-mails enviados: {n} · erros: {erros}")
    return 1 if erros and not n else 0


if __name__ == "__main__":
    sys.exit(executar())
