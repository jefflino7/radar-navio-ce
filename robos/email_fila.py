"""Caixa de saída de e-mails (ra_email_fila): o robô do GitHub envia pela conta noreply@aduana.org.

Hoje: resumo agrupado do Robô Consultar CCT (aéreo), um e-mail por rodada com chegadas, presenças
e, uma vez por dia, o que precisa de atenção. Quem grava na fila é o script do Tampermonkey.
"""
import html
import sys

import comum as C
import email_ce as EC

ROBO = "Robô E-mail Chegadas"
COL_FILA = "ra_email_fila"
PADRAO_AEREO = ["internacional@aduana.org", "atendimento@aduana.org"]
F = EC.F
e = lambda s: html.escape(str(s or ""))


def _tabela(cab, linhas, cor):
    th = "".join(f'<th style="{F}text-align:left;padding:8px 10px;background:{cor}12;color:#33405e;font-size:12px;border-bottom:1px solid #e3e7f1">{e(c)}</th>' for c in cab)
    tr = "".join("<tr>" + "".join(
        f'<td style="{F}padding:8px 10px;border-bottom:1px solid #eef1f7;font-size:13px;color:#18203f;{"font-weight:bold" if i == 0 else ""}">{e(v) or "—"}</td>'
        for i, v in enumerate(l)) + "</tr>" for l in linhas)
    return f'<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border:1px solid #e3e7f1;border-radius:8px;border-collapse:separate"><tr>{th}</tr>{tr}</table>'


def _secao(icone, titulo, n, cor, conteudo, sub=""):
    s = f'<div style="{F}font-size:12px;color:#7a819c;margin-top:2px">{e(sub)}</div>' if sub else ""
    return (f'<tr><td style="padding:16px 22px 4px"><div style="{F}font-size:15px;font-weight:bold;color:{cor}">{icone} {e(titulo)} '
            f'<span style="display:inline-block;background:{cor};color:#fff;border-radius:10px;padding:1px 8px;font-size:12px;margin-left:4px">{n}</span></div>{s}</td></tr>'
            f'<tr><td style="padding:6px 22px 4px">{conteudo}</td></tr>')


def _card(n, txt, cor):
    return f'<td style="background:{cor};border-radius:8px;padding:10px 12px;{F}color:#fff;width:33%"><div style="font-size:24px;font-weight:bold">{n}</div><div style="font-size:12px">{e(txt)}</div></td>'


def montar_cct_aereo(d):
    ch, pr, at = d.get("chegadas") or [], d.get("presencas") or [], d.get("atencao") or []
    data, rod = d.get("data", ""), d.get("rodada", "")
    partes = [f"{len(ch)} chegaram"] if ch else []
    if pr:
        partes.append(f"{len(pr)} presença" + ("s" if len(pr) > 1 else ""))
    assunto = f"[Aéreo] Chegadas {data[:5]} – rodada {rod}" + (" – " + " · ".join(partes) if partes else "")
    cards = (_card(len(ch), "chegaram no Brasil", "#14975a") + '<td style="width:8px"></td>'
             + _card(len(pr), "presença de carga registrada", "#1769c2") + '<td style="width:8px"></td>'
             + _card(len(at), "precisam de atenção", "#b45309"))
    corpo = ""
    if ch:
        corpo += _secao("✈", "Chegaram no Brasil", len(ch), "#14975a", _tabela(["Processo", "Importador", "Doc. Carga", "Chegada no Brasil", "Local de despacho"],
                        [(x.get("codigo"), x.get("importador"), x.get("docCarga"), x.get("chegada"), x.get("localDespacho")) for x in ch], "#14975a"), "Datas novas encontradas nesta rodada")
    if pr:
        corpo += _secao("📦", "Presença de carga registrada", len(pr), "#1769c2", _tabela(["Processo", "Importador", "Doc. Carga", "Chegada no Brasil", "Presença de carga"],
                        [(x.get("codigo"), x.get("importador"), x.get("docCarga"), x.get("chegada"), x.get("presenca")) for x in pr], "#1769c2"))
    if at:
        corpo += _secao("⚠", "Precisam de atenção", len(at), "#b45309", _tabela(["Processo", "Importador", "Situação", "Detalhe"],
                        [(x.get("codigo"), x.get("importador"), x.get("situacao"), x.get("detalhe")) for x in at], "#b45309"), "Só aparecem aqui uma vez por dia")
    prox = f"Próxima rodada: {d['proxima']}. " if d.get("proxima") else ""
    corpo_html = f"""<div style="background:#f3f5fa;padding:24px 0"><table role="presentation" cellpadding="0" cellspacing="0" style="max-width:700px;width:100%;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;border:1px solid #e3e7f1">
<tr><td style="background:#3b1fa6;padding:14px 22px;{F}color:#fff;font-size:15px;font-weight:bold">Robô Consultar CCT <span style="font-weight:normal;opacity:.85">· Aéreo · Aduana Projetos</span></td></tr>
<tr><td style="padding:20px 22px 4px;{F}color:#18203f;font-size:14px">Prezados,<br><br>Resumo da consulta ao <b>CCT Aéreo</b> da rodada das <b>{e(rod)} de {e(data)}</b>:</td></tr>
<tr><td style="padding:10px 22px"><table role="presentation" cellpadding="0" cellspacing="0" style="width:100%"><tr>{cards}</tr></table></td></tr>
{corpo}
<tr><td style="padding:16px 22px 20px;{F}color:#7a819c;font-size:12px;border-top:1px solid #eef1f7">{e(prox)}As datas já foram gravadas no Sigraweb pela consulta ao CCT.<br>Mensagem automática do Robô Consultar CCT — não responda este e-mail.</td></tr></table></div>"""
    linhas = [f"Resumo do CCT Aéreo – rodada das {rod} de {data}", ""]
    for t, l, k in (("CHEGARAM NO BRASIL", ch, "chegada"), ("PRESENÇA DE CARGA", pr, "presenca")):
        if l:
            linhas += [t] + [f"▸ {x.get('codigo')} · {x.get('importador') or ''} · {x.get('docCarga') or ''} · {x.get(k) or ''}" for x in l] + [""]
    if at:
        linhas += ["PRECISAM DE ATENÇÃO"] + [f"▸ {x.get('codigo')} · {x.get('situacao')} · {x.get('detalhe') or ''}" for x in at] + [""]
    linhas += ["Mensagem automática — não responda."]
    return assunto, "\r\n".join(linhas), corpo_html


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
    for doc in db.collection(COL_FILA).where("enviado", "==", False).limit(20).stream():
        d = doc.to_dict()
        if d.get("tipo") != "cct-aereo" or not (d.get("chegadas") or d.get("presencas")):
            doc.reference.update({"enviado": True, "enviadoEm": C.agora_ms(), "obs": "sem novidade ou tipo desconhecido"})
            continue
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
        C.historico(ROBO, "e-mail de chegadas do aéreo enviado", "", f"rodada {d.get('rodada')} de {d.get('data')} · {len(d.get('chegadas') or [])} chegadas · {len(d.get('presencas') or [])} presenças")
        n += 1
    C.status_robo(ROBO, not erros, f"{n} e-mails de chegadas do aéreo enviados" + (f" · {erros} com erro" if erros else ""))
    C.log(ROBO, f"e-mails enviados: {n} · erros: {erros}")
    return 1 if erros and not n else 0


if __name__ == "__main__":
    sys.exit(executar())
